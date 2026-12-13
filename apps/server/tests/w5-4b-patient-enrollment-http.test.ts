import { apiErrorSchema } from '@clinmesh/contracts/his'
import { orderSetDraftBundleSchema } from '@clinmesh/contracts/order-set-templates'
import { adminDiseasePackEnablementResponseSchema } from '@clinmesh/contracts/disease-pack'
import { diseasePackRuntimeBundleSchema, diseasePackToggleResponseSchema } from '@clinmesh/contracts/disease-pack'
import { enableLegacyPack } from './fixtures/legacy-pack-toggle.ts'
import { subjectPackReadResponseSchema, subjectPackWriteResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { CommandExecutor, FhirRepository, commandRequestHash } from '../src/kernel/index.ts'
import { z } from 'zod'
import { selectAdditionalDoctorRole } from './fixtures/outpatient-workflow-http-helpers.ts'
import { HOSPITAL_CATALOG_PORT } from '../src/modules/hospital-catalog/index.ts'
import { CLINICAL_REPORTED_FACTS_PORT, DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { SUBJECT_PACK_TRANSACTION_PORT, type PackBindingPlanImpactPort } from '../src/modules/clinical-evidence/ports.ts'
import { clinicalReportedFactSchema } from '@clinmesh/contracts/clinical-reported-fact'
import { clinicalFactLedgerSchema, clinicalFactVerificationResponseSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { confirmPatientPackBindingResponseSchema, exitImpactResponseSchema, readPatientPackBindingsResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { previewExitCli, readSubjectCli, writeEnrollmentCli } from './fixtures/patient-pack-cli.ts'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { directIntakeResponseSchema } from '@clinmesh/contracts/his'
import { AuditQuery, WorkspaceRepository } from '../src/kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, CARE_TEAM_WRITE_PORT } from '../src/modules/identity/ports.ts'
import { PatientPackBindingService } from '../src/modules/clinical-evidence/application/patient-pack-binding-service.ts'
import { PatientPackBindingRepository } from '../src/modules/clinical-evidence/infra/patient-pack-binding-repository.ts'
import { PACK_BINDING_PLAN_IMPACT_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createPatientResponseSchema, doctorQueueSchema, registrationCatalogSchema, registrationResponseSchema, triageResponseSchema, startVisitResponseSchema } from '@clinmesh/contracts/his'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const roots: string[] = []
const runtimes: Awaited<ReturnType<typeof createClinMeshRuntime>>[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
async function open(existingRoot?: string, packBindingPlanImpact?: PackBindingPlanImpactPort) {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), 'clinmesh-866-'))
  if (!roots.includes(root)) roots.push(root)
  const runtime = await createClinMeshRuntime({
    ...(packBindingPlanImpact ? { packBindingPlanImpact } : {}),
    databasePath: join(root, 'main.sqlite'), authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-866-at-least-32',
    cursorSecret: 'synthetic-cursor-secret-866-at-least-32', demoPassword: 'Synthetic-Password-Aa1!', migrationMode: 'apply',
    trustedOrigins: ['http://localhost'], skipStartupExamVerification: true, passwordHasher: FAST_TEST_PASSWORD_HASHER,
    chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
  })
  runtimes.push(runtime)
  const login = async (email = 'doctor@demo.clinmesh.local') => {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email, password: 'Synthetic-Password-Aa1!' }) })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    return { cookie, actor: (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
  }
  const post = async (email: string, path: string, input: unknown, expectedVersions: Record<string, string> = {}) => {
    const session = await login(email)
    const response = await runtime.app.request(path, { method: 'POST', headers: { cookie: session.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input, expectedVersions }) })
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json() as Promise<unknown>
  }
  const doctor = await login()
  const read = (patientId: string, session = doctor) => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings`, { headers: { cookie: session.cookie, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! } })
  const confirm = (patientId: string, body: unknown, key: string = randomUUID(), session = doctor, origin = 'http://localhost') => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/confirm`, {
    method: 'POST', headers: { cookie: session.cookie, origin, 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input: body }),
  })
  const preview = (patientId: string, session = doctor) => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/coronary-cad/exit-impact`, { headers: { cookie: session.cookie, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! } })
  const exit = (patientId: string, input: unknown, key: string = randomUUID(), session = doctor) => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/exit`, {
    method: 'POST', headers: { cookie: session.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input }),
  })
  const assign = (patientId: string) => runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(doctor.actor, {
    subjectKind: 'patient', subjectId: patientId, patientId, organizationId: doctor.actor.organizationId!, practitionerRoleId: doctor.actor.practitionerRoleId!,
  }))
  return { root, runtime, login, post, doctor, read, confirm, preview, exit, assign }
}
async function startCase(w: Awaited<ReturnType<typeof open>>) {
  const registrar = 'registrar@demo.clinmesh.local'
  const patient = createPatientResponseSchema.parse(await w.post(registrar, '/api/his/v1/patients', { birthDate: '1964-06-15', gender: 'male', identifier: `SYN-866-${randomUUID()}`, name: '合成入组患者' })).data.patient
  const session = await w.login(registrar)
  const catalog = registrationCatalogSchema.parse(await (await w.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: session.cookie } })).json())
  const registered = registrationResponseSchema.parse(await w.post(registrar, '/api/his/v1/registrations/actions/register', {
    departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id, patientId: patient.id,
    visitDate: catalog.virtualDate, visitTypeId: catalog.visitTypes[0]!.id,
  }, { [`Patient/${patient.id}`]: patient.versionId })).data
  const triaged = triageResponseSchema.parse(await w.post('triage@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
    acuityCode: 'level-2', chiefComplaint: '胸痛', pulseBpm: 72, temperatureC: 36.5, respirationBpm: 18,
    bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98,
  }, { [`Encounter/${registered.encounterId}`]: '1', [`Task/${registered.queueTaskId}`]: '1' })).data
  startVisitResponseSchema.parse(await w.post('doctor@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {}, { [`Encounter/${registered.encounterId}`]: triaged.encounterVersion, [`Task/${triaged.doctorTaskId}`]: '1' }))
  const queue = doctorQueueSchema.parse(await (await w.runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: w.doctor.cookie } })).json())
  return { patientId: patient.id, caseId: queue.items.find(item => item.encounterId === registered.encounterId)!.caseId }
}
function openLegacyDatabase(capturedRoot: string, root: string) {
  const migrations = join(root, 'migrations')
  cpSync(new URL('../drizzle', import.meta.url), migrations, { recursive: true, filter: path => !path.endsWith('.sql') || path.split('/').at(-1)! < '0173_' })
  cpSync(join(capturedRoot, 'disease-pack-artifacts'), join(root, 'disease-pack-artifacts'), { recursive: true })
  const database = openClinMeshDatabase({ databasePath: join(root, 'main.sqlite'), busyTimeoutMs: 5000 })
  const { driver } = database
  try {
    applyMigrations(database, migrations)
    driver.exec('DROP TABLE disease_pack_registry_activation')
    driver.pragma('foreign_keys = OFF')
    driver.prepare('ATTACH DATABASE ? AS captured').run(join(capturedRoot, 'main.sqlite'))
    const tables = z.array(z.object({ name: z.string().regex(/^\w+$/) })).parse(driver.prepare(`SELECT name FROM main.sqlite_schema
      WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_migration','clinical_prompt_card_snapshot')
      AND name IN (SELECT name FROM captured.sqlite_schema WHERE type='table') ORDER BY rowid`).all())
    driver.transaction(() => {
      for (const { name } of tables) {
        const filter = name === 'runtime_metadata' ? "WHERE key!='clinical-evidence.subject-conversion.v1'" : ''
        driver.exec(`INSERT OR REPLACE INTO main."${name}" SELECT * FROM captured."${name}" ${filter}`)
      }
    })()
    driver.exec('DETACH DATABASE captured')
    driver.pragma('foreign_keys = ON')
    expect(driver.pragma('foreign_key_check')).toEqual([])
    return database
  } catch (error) { database.close(); throw error }
}

it('旧病例转换失败保留来源，修复后按科室与医生独立锁版，重启和恢复均可重读', async () => {
  const world = await open()
  const { runtime, doctor } = world
  const { patientId, caseId } = await startCase(world)
  const cookie = await selectAdditionalDoctorRole(runtime, 'Synthetic-Password-Aa1!')
  const other = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  const { workspaceId, epoch } = doctor.actor
  const { driver } = runtime.database
  const catalog = registrationCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: (await world.login('registrar@demo.clinmesh.local')).cookie } })).json())
  const departmentId = 'department-868'
  runtime.fhir.create(doctor.actor, { resourceType: 'Organization', id: departmentId, active: true, name: '合成第二科室', partOf: { reference: `Organization/${doctor.actor.organizationId}` } })
  driver.prepare(`INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES (?,?,?,'department','other-868','合成第二科室','Synthetic')`).run(workspaceId, epoch, departmentId)
  driver.prepare("UPDATE outpatient_case SET status='completed' WHERE case_id=?").run(caseId)
  const second = directIntakeResponseSchema.parse(await world.post('doctor@demo.clinmesh.local', '/api/his/v1/outpatient/cases/actions/direct-intake', {
    patientId, departmentId, locationId: catalog.locations[0]!.id, initialStatus: 'first-visit', intakeSource: 'direct-intake',
  }, { [`Patient/${patientId}`]: '1' })).data
  const time = '2026-01-01T00:00:00.000Z'
  const packId = 'coronary-cad'
  const packVersion = '2026-12-11.r1'
  await runtime.close()
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-868-legacy-'))
  roots.push(root)
  const legacy = openLegacyDatabase(world.root, root)
  const { databasePath } = legacy
  const commands = new CommandExecutor(legacy, new FhirRepository(legacy))
  const ids = [caseId, second.caseId]
  for (const subjectId of ids) {
    const actor = subjectId === caseId ? doctor.actor : other
    commands.auditRead(actor, 'disease-pack.exit', { subjectKind: 'outpatient', subjectId, packId, exitCriterionId: 'rule-out', exitReasonZh: '合成排除' }, 'success')
    const auditId = new AuditQuery(legacy).findLatestAuditIdByOperation(actor, 'disease-pack.exit')!
    legacy.driver.prepare(`INSERT INTO disease_pack_exit_state VALUES (?,?,'outpatient',?,?,'exited','rule-out','合成排除','["fact-868"]',?,1,?,NULL,NULL)`).run(workspaceId, epoch, subjectId, packId, auditId, time)
  }
  const originalKey = randomUUID()
  const receipt = enableLegacyPack(legacy, commands, other, { kind: 'outpatient', id: second.caseId, key: originalKey, expectedVersion: 3, note: '本次采用' })
  const { contentHash } = z.object({ contentHash: z.string() }).parse(legacy.driver.prepare('SELECT content_hash AS contentHash FROM disease_pack_version WHERE pack_id=? AND pack_version=?').get(packId, packVersion))
  legacy.close()
  const archive = join(root, 'disease-pack-artifacts', 'disease-packs', `${contentHash}.tar.gz`)
  const originalArchive = readFileSync(archive)
  writeFileSync(archive, 'synthetic-corruption')
  const repair = async (reason: RegExp, fix: (db: typeof driver) => void) => {
    await expect(open(root).then(() => 'unexpected success')).rejects.toThrow(reason)
    const db = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5000 })
    try {
      expect(db.driver.prepare('SELECT * FROM disease_pack_exit_state').all()).toHaveLength(2)
      expect(db.driver.prepare('SELECT * FROM disease_pack_activation_override').all()).toHaveLength(1)
      expect(db.driver.prepare('SELECT * FROM patient_pack_binding').all()).toEqual([])
      expect(new WorkspaceRepository(db).readRuntimeMetadata('clinical-evidence.subject-conversion.v1')).toBeUndefined()
      fix(db.driver)
    } finally { db.close() }
  }
  await repair(/归档/, () => writeFileSync(archive, originalArchive))
  await repair(/唯一可证明/, db => {
    const snapshot = db.prepare(`INSERT INTO clinical_prompt_card_snapshot VALUES (?,?,'outpatient',?,'encounter',?,'encounter-open',?,?,NULL,'display','[]','{}',?,?)`)
    snapshot.run(workspaceId, epoch, caseId, 'snapshot', packId, packVersion, time, '2025-12-31T00:00:00.000Z')
    snapshot.run(workspaceId, epoch, second.caseId, 'old', packId, 'older-version', time, time)
  })
  await repair(/唯一可证明/, db => {
    db.prepare("UPDATE clinical_prompt_card_snapshot SET created_as_of=? WHERE card_id='snapshot'").run(time)
    db.prepare(`INSERT INTO clinical_prompt_card_snapshot VALUES (?,?,'outpatient',?,'encounter','conflict','encounter-open',?,'another-version',NULL,'display','[]','{}',?,?)`).run(workspaceId, epoch, caseId, packId, time, time)
  })
  await repair(/唯一可证明/, db => db.exec("DELETE FROM clinical_prompt_card_snapshot WHERE card_id='conflict'; UPDATE disease_pack_activation_override SET updated_by_actor_id='missing'"))
  await repair(/署名/, db => {
    db.prepare('UPDATE disease_pack_activation_override SET updated_by_actor_id=?').run(other.actorId)
    db.prepare("UPDATE disease_pack_exit_state SET re_enabled_by_actor_id=? WHERE status='re-enabled'").run(doctor.actor.actorId)
  })
  await repair(/重新启用/, db => {
    db.prepare("UPDATE disease_pack_exit_state SET re_enabled_by_actor_id=? WHERE status='re-enabled'").run(other.actorId)
    db.exec("UPDATE disease_pack_activation_override SET updated_at='2027-01-01T00:00:00.000Z'")
  })
  await repair(/开关/, db => {
    db.exec("UPDATE disease_pack_activation_override SET updated_at=(SELECT re_enabled_at FROM disease_pack_exit_state WHERE status='re-enabled')")
    db.prepare(`UPDATE action_trace SET effect_json=json_set(effect_json,'$[0].reference','DiseasePackActivation/outpatient:another:coronary-cad') WHERE request_id=?`).run(receipt.requestId)
  })
  await repair(/回执/, db => {
    db.prepare('UPDATE action_trace SET effect_json=? WHERE request_id=?').run(JSON.stringify(receipt.effects), receipt.requestId)
    db.exec(`CREATE TRIGGER reject_conversion BEFORE INSERT ON runtime_metadata WHEN NEW.key='clinical-evidence.subject-conversion.v1' BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END`)
  })
  await repair(/synthetic interruption/, db => db.exec('DROP TRIGGER reject_conversion'))
  const converted = await open(root)
  const replay = await converted.runtime.app.request(`/api/his/v1/outpatient/cases/${second.caseId}/disease-packs/${packId}/toggle`, {
    method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': originalKey, 'x-clinmesh-practitioner-role': other.practitionerRoleId! },
    body: JSON.stringify({ input: { expectedVersion: 3, overrideMode: 'enabled', note: '本次采用' } }),
  })
  expect(await replay.json()).toEqual(receipt)
  const database = converted.runtime.database
  const check = async (current: typeof world) => {
    const key = { patientId, subjectKind: 'outpatient' as const, subjectId: second.caseId }
    const port = current.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    const changes = () => current.runtime.database.driver.prepare('SELECT total_changes() AS changes').get()
    const before = changes()
    for (const subjectId of ids) {
      const result = port.readSubjectBindings!(current.doctor.actor, { ...key, subjectId })
      expect(result.enrollments).toEqual([])
      expect(result.items).toMatchObject([{ binding: { subjectId, packVersion, status: subjectId === caseId ? 'disabled' : 'adopted',
        updatedByActorId: subjectId === caseId ? doctor.actor.actorId : other.actorId, evidence: [{ matchedFactIds: ['fact-868'] }] } }])
    }
    expect(changes()).toEqual(before)
    expect(await readSubjectCli(current.runtime, current.doctor, key)).toMatchObject({ items: [{ packVersion, status: 'adopted', revision: 4 }] })
    const response = await current.runtime.app.request(`/api/his/v1/outpatient/cases/${second.caseId}/disease-packs`, { headers: { cookie: current.doctor.cookie } })
    expect(diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(row => row.packId === packId)).toMatchObject({ version: packVersion, manualOverrideNote: '本次采用', bindingStatus: 'adopted' })
  }
  await check(converted)
  expect(database.driver.prepare(`SELECT json_extract(legacy_provenance_json,'$.exit.exit_summary_delivered') AS delivered, json_extract(legacy_provenance_json,'$.override.version') AS revision FROM patient_pack_binding WHERE subject_id=?`).get(second.caseId)).toEqual({ delivered: 1, revision: 4 })
  const backupPath = join(root, 'backup.sqlite')
  const backup = await backupDatabase(database, backupPath)
  const restoredRoot = mkdtempSync(join(tmpdir(), 'clinmesh-868-restore-'))
  roots.push(restoredRoot)
  const destinationPath = join(restoredRoot, 'main.sqlite')
  await restoreDatabase({ authorityDatabasePath: databasePath, backupPath, destinationPath, busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
  cpSync(join(root, 'disease-pack-artifacts'), join(restoredRoot, 'disease-pack-artifacts'), { recursive: true })
  const restored = openClinMeshDatabase({ databasePath: destinationPath, busyTimeoutMs: 5000 })
  try {
    expect(canonicalStateHash(restored)).toBe(backup.canonicalStateHash)
    expect(restored.driver.pragma('foreign_key_check')).toEqual([])
  } finally { restored.close() }
  await check(await open(restoredRoot))
  await converted.runtime.close()
  await check(await open(root))
}, 60_000)

it('入组路径拒绝超长患者编号和正文覆盖路径', async () => {
  const w = await open()
  const id = 'p'.repeat(129)
  const body = confirmation('case')
  for (const response of [await w.read(id), await w.confirm(id, body), await w.confirm('patient', { ...body, patientId: 'other' })]) {
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
  }
}, 60_000)

it('拒绝空依据及触发器与依据不对应的建议读取和确认', async () => {
  const w = await open()
  const { caseId, patientId } = await startCase(w)
  const candidate = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).findTriggerCandidates({ context: w.doctor.actor, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' }).find(row => row.packId === 'coronary-cad')!
  for (const bad of [{ basis: [] }, { matchedTriggerIds: [...candidate.matchedTriggerIds, 'missing'] }, { basis: [...candidate.basis, { ...candidate.basis[0], triggerId: 'other' }] }]) {
    const evidence = JSON.stringify([{ kind: 'trigger-suggestion', candidate: { ...candidate, ...bad } }])
    const actor = w.doctor.actor
    w.runtime.database.driver.prepare(`INSERT INTO patient_pack_binding (workspace_id,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,evidence_json,revision,created_by_actor_id,updated_by_actor_id,created_at,updated_at)
      VALUES (?,?,'bad','enrollment',?,'coronary-cad','suggested','trigger-suggestion',?,1,?,?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`).run(actor.workspaceId, actor.epoch, patientId, evidence, actor.actorId, actor.actorId)
    for (const response of [await w.read(patientId), await w.confirm(patientId, confirmation(caseId, 1))]) {
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(w.runtime.database.driver.prepare("DELETE FROM patient_pack_binding WHERE binding_id='bad' AND revision=1 AND status='suggested'").run().changes).toBe(1)
  }
}, 60_000)

it('计划 owning 事务回滚不留下采用，选择必须引用同主体已采用声明', async () => {
  const w = await open()
  const { patientId } = await startCase(w)
  const port = w.runtime.moduleHost.ports.resolve(SUBJECT_PACK_TRANSACTION_PORT)
  const declarations = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const actor = w.doctor.actor
  const key = { patientId, subjectKind: 'care-plan' as const, subjectId: 'test-plan' }
  const identity = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
  const owner = { resolveForSignature: () => ({ patientId, scope: { kind: 'hospital' as const } }) }
  const apply = (declarationId: string) => port.adoptInTransaction(actor, { ...key, ...identity, expectedRevision: 0, reason: '合成签批' }, owner, {
    'follow-up.lipids': { ...identity, section: 'followUpProtocols', declarationId },
  })
  const read = (subjectId = key.subjectId) => declarations.readSubjectBindings!(actor, { ...key, subjectId })
  const id = 'cad-secondary-prevention-followup'
  expect(() => apply(id)).toThrow()
  expect(() => w.runtime.commands.runInTransaction(() => apply('nonexistent'))).toThrow()
  expect(() => w.runtime.commands.runInTransaction(() => { apply(id); throw new Error('签批失败') })).toThrow('签批失败')
  expect(read().items).toEqual([])
  w.runtime.commands.runInTransaction(() => apply(id))
  expect(read()).toMatchObject({ enrollments: [], items: [{ binding: { ...identity, decisionChoices: { 'follow-up.lipids': { declarationId: id } } } }] })
  expect(read('another-plan').items).toEqual([])
}, 60_000)

it('主体采用锁版、停用与长期入组独立，旧修订拒绝而原键恢复', async () => {
  const w = await open()
  const { patientId, caseId } = await startCase(w)
  const base = `/api/his/v1/patients/${patientId}/disease-pack-bindings`
  const headers = { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }
  const body = { subjectKind: 'outpatient', subjectId: caseId, packId: 'coronary-cad', packVersion: '2026-12-11.r1', expectedRevision: 0, reason: '本次评估' }
  const write = (action: string, input = body, key: string = randomUUID()) => w.runtime.app.request(`${base}/${action}`, { method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify({ input }) })
  const reject = async (response: Response, status: number, code: string) => {
    expect(response.status).toBe(status)
    expect(apiErrorSchema.parse(await response.json()).error.code).toBe(code)
  }
  const confirmed = await w.confirm(patientId, confirmation(caseId))
  expect(confirmed.status).toBe(200)
  const enrollment = confirmPatientPackBindingResponseSchema.parse(await confirmed.json()).data.binding
  const before = readPatientPackBindingsResponseSchema.parse(await (await w.read(patientId)).json())
  expect(before.items).toEqual([enrollment])
  const adopted = await write('adopt', body, 'original-867')
  expect(adopted.status, await adopted.clone().text()).toBe(200)
  const receipt = subjectPackWriteResponseSchema.parse(await adopted.json())
  expect(receipt).toMatchObject({ data: { binding: { status: 'adopted', revision: 1, packVersion: body.packVersion } } })
  await reject(await write('disable'), 409, 'PACK_BINDING_REV_CONFLICT')
  const disabledPack = await write('disable', { ...body, expectedRevision: 1 })
  expect(disabledPack.status).toBe(200)
  expect(subjectPackWriteResponseSchema.parse(await disabledPack.json()).data.binding.status).toBe('disabled')
  expect(subjectPackWriteResponseSchema.parse(await (await write('adopt', body, 'original-867')).json())).toEqual(receipt)
  const read = await w.runtime.app.request(`${base}/subjects/outpatient/${caseId}`, { headers })
  expect(subjectPackReadResponseSchema.parse(await read.json())).toMatchObject({ patientId, items: [{ subjectId: caseId, status: 'disabled', revision: 2, packVersion: body.packVersion }] })
  const packsPath = `/api/his/v1/outpatient/cases/${caseId}/disease-packs`
  const load = async () => diseasePackRuntimeBundleSchema.parse(await (await w.runtime.app.request(packsPath, { headers })).json()).packs.find(pack => pack.packId === body.packId)
  expect(await load()).toMatchObject({ manualOverride: 'disabled', manualOverrideVersion: 2, activationStatus: 'inactive', currentStageId: null })
  for (const suffix of ['tasks/pci-preop-guideline-advice/readiness', 'tasks/pci-preop-guideline-advice/facts', 'knowledge']) {
    await reject(await w.runtime.app.request(`${packsPath}/${body.packId}/${suffix}`, { headers }), 404, 'DISEASE_PACK_NOT_FOUND')
  }
  const togglePack = (expectedVersion?: number, key: string = randomUUID()) => w.runtime.app.request(`${packsPath}/${body.packId}/toggle`, {
    method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify({ overrideMode: 'auto', expectedVersion }),
  })
  for (const expectedVersion of [undefined, 1]) {
    await reject(await togglePack(expectedVersion), 409, 'PACK_BINDING_REV_CONFLICT')
  }
  const toggleKey = randomUUID()
  const toggle = await togglePack(2, toggleKey)
  expect(toggle.status, await toggle.clone().text()).toBe(200)
  const original = diseasePackToggleResponseSchema.parse(await toggle.json())
  expect(original.data).toMatchObject({ manualOverrideVersion: 3, bindingStatus: 'suggested' })
  expect(await load()).toMatchObject({ manualOverride: null, manualOverrideVersion: 3, activationStatus: 'inactive', currentStageId: null, stages: [], readinessTasks: [] })
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(patientId)).json())).toEqual(before)
  for (const extra of [{ subjectKind: 'care-plan' }, { subjectKind: 'diagnostic-closure' }, { subjectKind: 'patient' }]) {
    await reject(await write('adopt', { ...body, ...extra }), 422, 'PACK_BINDING_SUBJECT_MISMATCH')
  }
  const forged = { ...body, departmentCode: 'forged' }
  await reject(await write('adopt', forged), 400, 'INVALID_INPUT')
  const draft = () => w.runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/order-set-drafts?templateId=chest-pain-stat-workup`, { headers })
  await reject(await draft(), 409, 'WORKFLOW_CONFLICT')
  const readopt = await write('adopt', { ...body, expectedRevision: 3 })
  expect(readopt.status).toBe(200)
  expect(subjectPackWriteResponseSchema.parse(await readopt.json()).data.binding.revision).toBe(4)
  const currentReplay = await togglePack(2, toggleKey)
  expect(currentReplay.status).toBe(200)
  expect(diseasePackToggleResponseSchema.parse(await currentReplay.json())).toEqual(original)
  const legacyHash = commandRequestHash({ context: w.doctor.actor, expectedVersions: {}, operation: 'doctor.case.disease-packs.toggle',
    input: { caseId, packId: body.packId, overrideMode: 'auto' } })
  const { bindingStatus: _status, ...legacyData } = original.data
  const legacy = {
    ...original, data: { ...legacyData, manualOverrideVersion: 0 },
    effects: [{ kind: 'updated', reference: `DiseasePackActivation/outpatient:${caseId}:${body.packId}`, versionId: '0' }],
  }
  expect(w.runtime.database.driver.prepare('UPDATE command_receipt SET request_hash=?, response_json=? WHERE idempotency_key=?')
    .run(legacyHash, JSON.stringify(legacy), toggleKey).changes).toBe(1)
  const replay = await togglePack(undefined, toggleKey)
  expect(replay.status).toBe(200)
  expect(diseasePackToggleResponseSchema.parse(await replay.json())).toEqual(legacy)
  expect(await load()).toMatchObject({ manualOverrideVersion: 4, bindingStatus: 'adopted' })
  const generated = await draft()
  expect(generated.status).toBe(200)
  const bundle = orderSetDraftBundleSchema.parse(await generated.json())
  expect(bundle.drafts.map(row => row.template.id)).toEqual(['chest-pain-stat-workup'])
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', {
    method: 'POST', headers: { ...headers, cookie: admin.cookie, 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! },
    body: JSON.stringify({ scope: { kind: 'hospital' }, expectedRevision: 1 }),
  })
  expect(disabled.status).toBe(200)
  adminDiseasePackEnablementResponseSchema.parse(await disabled.json())
  expect(await load()).toMatchObject({ bindingStatus: 'adopted', version: body.packVersion })
  await reject(await w.confirm(patientId, confirmation(caseId, 1)), 404, 'DISEASE_PACK_NOT_FOUND')
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(patientId)).json())).toEqual(before)
}, 60_000)

function confirmation(caseId: string, expectedRevision = 0) {
  return { packId: 'coronary-cad', responsibility: { kind: 'outpatient', id: caseId }, expectedRevision, reason: '医生评估需长期冠心病管理', evidence: [{ kind: 'clinician-assessment', note: '已核对病史及本次诊疗资料' }] }
}

it('具备患者责任的非人类医生也不能首次执行退出命令', async () => {
  const work = await open()
  const { patientId, caseId } = await startCase(work)
  expect((await work.confirm(patientId, confirmation(caseId))).status).toBe(200)
  work.assign(patientId)
  const { commands, database, fhir, diseasePacks, clinicalEvidence, moduleHost } = work.runtime
  const service = new PatientPackBindingService({
    commands, repository: new PatientPackBindingRepository(database), fhir, diseasePacks, factLedger: clinicalEvidence.factLedger,
    planImpact: () => moduleHost.ports.resolve(PACK_BINDING_PLAN_IMPACT_PORT),
    access: () => moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT),
    careTeam: () => moduleHost.ports.resolve(CARE_TEAM_SERVICE_PORT),
    declarations: () => moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT),
    outpatient: () => undefined, inpatient: () => undefined, organizationPacks: () => [], now: () => '2026-12-12T00:00:00Z',
  })
  const agent = { ...work.doctor.actor, actorKind: 'agent' as const }
  const { packId, revision, fingerprint } = service.exitImpact(agent, patientId, 'coronary-cad')
  expect(() => service.exit(agent, patientId, { packId, expectedRevision: revision, fingerprint, reason: '患者转诊' }, randomUUID()))
    .toThrowError(expect.objectContaining({ code: 'ROLE_NOT_ALLOWED' }))
  expect(service.read(work.doctor.actor, patientId).items).toMatchObject([{ status: 'active', revision }])
})

it('退出长期管理须患者责任，重启保留无计划快照，重新确认后仍可恢复退出原回执', async () => {
  const work = await open()
  const { patientId, caseId } = await startCase(work)
  expect((await work.confirm(patientId, confirmation(caseId))).status).toBe(200)
  expect((await work.preview(patientId)).status).toBe(403)
  work.assign(patientId)
  const preview = await work.preview(patientId)
  expect(preview.status).toBe(200)
  const impact = z.object({ fingerprint: z.string() }).passthrough().parse(await preview.json())
  expect(impact).toMatchObject({ patientId, packId: 'coronary-cad', revision: 1, status: 'not-installed', plans: [] })
  const body = { packId: 'coronary-cad', expectedRevision: 1, fingerprint: impact.fingerprint, reason: '患者转诊' }
  const other = await startCase(work)
  expect((await work.confirm(other.patientId, confirmation(other.caseId))).status).toBe(200)
  work.assign(other.patientId)
  expect(await (await work.exit(other.patientId, body)).json()).toMatchObject({ error: { code: 'PACK_BINDING_IMPACT_CHANGED' } })
  for (const invalid of [{ reason: ' ' }, { fingerprint: 'bad' }, { patientId: 'other' }]) expect((await work.exit(patientId, { ...body, ...invalid })).status).toBe(400)
  const keys = [randomUUID(), randomUUID()]
  const results = await Promise.all(keys.map(key => work.exit(patientId, body, key)))
  expect(results.map(result => result.status).sort()).toEqual([200, 409])
  expect(await results.find(result => result.status === 409)!.json()).toMatchObject({ error: { code: 'PACK_BINDING_REV_CONFLICT' } })
  const winner = results.findIndex(result => result.status === 200)
  const receipt = confirmPatientPackBindingResponseSchema.parse(await results[winner]!.json())
  expect(receipt.data.binding).toMatchObject({ status: 'exited', revision: 2, exitedAt: expect.any(String), exitedByActorId: work.doctor.actor.actorId, exitReason: body.reason, affectedPlans: [] })
  await work.runtime.close()
  runtimes.splice(runtimes.indexOf(work.runtime), 1)
  const restarted = await open(work.root)
  expect(await (await restarted.read(patientId)).json()).toEqual({ patientId, items: [receipt.data.binding] })
  expect((await restarted.confirm(patientId, { ...confirmation(caseId, 2), evidence: [] })).status).toBe(400)
  expect((await restarted.confirm(patientId, confirmation(caseId, 2))).status).toBe(200)
  expect(await (await restarted.exit(patientId, body, keys[winner])).json()).toEqual(receipt)
  const history = new AuditQuery(restarted.runtime.database).list(restarted.doctor.actor)
  expect(history.filter(event => event.operation === 'doctor.patient.disease-pack-binding.exit' && event.outcome === 'success')).toHaveLength(1)
  expect((await restarted.exit(patientId, { ...body, reason: '其他理由' }, keys[winner])).status).toBe(409)
  expect(await (await restarted.read(patientId)).json()).toMatchObject({ items: [{ status: 'active', revision: 3, exitedAt: null }] })
  const current = await previewExitCli(restarted.runtime, restarted.doctor, patientId, body.packId)
  const cli = await writeEnrollmentCli(restarted.runtime, restarted.doctor, { ...body, patientId, expectedRevision: current.revision, fingerprint: current.fingerprint }, randomUUID(), 'exit')
  expect(cli.data.binding).toMatchObject({ status: 'exited', revision: 4, affectedPlans: [] })
}, 60_000)

it('退出完整核验两份计划，拒绝隐藏、不可用、新增与事务内版本漂移，原键恢复不重查', async () => {
  const plans = ['first', 'hidden'].map(planId => ({ planId, status: 'active' as const, version: '1', packVersion: 'v1', responsibility: { subjectKind: 'care-plan' as const, subjectId: planId, organizationId: 'unit' } }))
  let unavailable = false
  let denied = true
  let barrier = false
  const work = await open(undefined, {
    listCompletePlans: () => unavailable ? { status: 'unavailable', reason: 'hidden' } : { status: 'complete', plans },
    assertPlanWrite: (_actor, plan) => {
      if (denied && plan.planId === 'hidden') throw new Error(plan.planId)
      if (barrier) plans[0]!.version = '2'
    },
  })
  const { caseId, patientId } = await startCase(work)
  expect((await work.confirm(patientId, confirmation(caseId))).status).toBe(200)
  work.assign(patientId)
  const forbidden = await work.preview(patientId)
  expect(forbidden.status).toBe(403)
  expect(await forbidden.text()).not.toContain('hidden')
  denied = false
  const impact = z.object({ fingerprint: z.string() }).passthrough().parse(await (await work.preview(patientId)).json())
  expect(impact).toMatchObject({ status: 'complete', plans })
  const body = { packId: 'coronary-cad', expectedRevision: 1, reason: '转诊交接', fingerprint: impact.fingerprint }
  denied = true
  expect((await work.exit(patientId, body)).status).toBe(403)
  denied = false
  unavailable = true
  expect((await work.preview(patientId)).status).toBe(503)
  expect((await work.exit(patientId, body)).status).toBe(503)
  unavailable = false
  plans.push({ ...plans[0]!, planId: 'new', responsibility: { ...plans[0]!.responsibility, subjectId: 'new' } })
  expect(await (await work.exit(patientId, body)).json()).toMatchObject({ error: { code: 'PACK_BINDING_IMPACT_CHANGED' } })
  plans.pop()
  barrier = true
  expect(await (await work.exit(patientId, body)).json()).toMatchObject({ error: { code: 'PACK_BINDING_IMPACT_CHANGED' } })
  barrier = false
  expect(await (await work.read(patientId)).json()).toMatchObject({ items: [{ revision: 1, status: 'active' }] })
  const fresh = z.object({ fingerprint: z.string() }).parse(await (await work.preview(patientId)).json())
  const key = randomUUID()
  const input = { ...body, ...fresh }
  const receipt = await (await work.exit(patientId, input, key)).json()
  expect(receipt).toMatchObject({ data: { binding: { affectedPlans: plans, status: 'exited' } } })
  expect(plans.map(plan => plan.status)).toEqual(['active', 'active'])
  denied = true
  expect(await (await work.read(patientId)).text()).not.toContain('hidden')
  unavailable = true
  expect(await (await work.exit(patientId, input, key)).json()).toEqual(receipt)
}, 60_000)

it('责任医生经 HTTP 确认长期入组并在重启后读取来源、依据、署名和修订，不含主体选择或包版本', async () => {
  const w = await open()
  const subject = await startCase(w)
  const response = await w.confirm(subject.patientId, confirmation(subject.caseId))
  expect(response.status, await response.clone().text()).toBe(200)
  const receipt = confirmPatientPackBindingResponseSchema.parse(await response.json())
  expect(receipt).toMatchObject({ data: { binding: { patientId: subject.patientId, packId: 'coronary-cad', status: 'active', sourceKind: 'clinician-confirm', revision: 1, packVersion: null, subjectKind: null, subjectId: null, decisionChoices: {}, activatedByActorId: w.doctor.actor.actorId } } })
  const before = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())
  expect(before).toMatchObject({ patientId: subject.patientId, items: [expect.objectContaining({ revision: 1, evidence: [expect.objectContaining({ reason: '医生评估需长期冠心病管理' })] })] })
  await w.runtime.close()
  runtimes.splice(runtimes.indexOf(w.runtime), 1)
  const restarted = await open(w.root)
  expect(await (await restarted.read(subject.patientId)).json()).toEqual(before)
}, 60_000)

it('CLI 按已读修订确认；同期望并发仅一方成功，条件改变及 Epoch 关闭后仍先恢复原回执', async () => {
  const w = await open()
  const subject = await startCase(w)
  const body = confirmation(subject.caseId)
  const key = 'enroll-cli-866'
  const receipt = await writeEnrollmentCli(w.runtime, w.doctor, { patientId: subject.patientId, ...body }, key, 'confirm')
  const raced = await Promise.all([w.confirm(subject.patientId, confirmation(subject.caseId, 1)), w.confirm(subject.patientId, confirmation(subject.caseId, 1))])
  expect(raced.map(response => response.status).sort()).toEqual([200, 409])
  expect(await raced.find(response => response.status === 409)!.json()).toMatchObject({ error: { code: 'PACK_BINDING_REV_CONFLICT' } })
  expect(confirmPatientPackBindingResponseSchema.parse(await raced.find(response => response.status === 200)!.json()).data.binding.revision).toBe(2)
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', {
    method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'hospital' }, expectedRevision: 1 }),
  })
  expect(disabled.status).toBe(200)
  expect(await (await w.confirm(subject.patientId, body, key)).json()).toEqual(receipt)
  const audits = new AuditQuery(w.runtime.database).list(w.doctor.actor).filter(event => event.operation === 'doctor.patient.disease-pack-binding.confirm' && event.outcome === 'success')
  expect(audits).toHaveLength(2)
  const reset = await w.runtime.app.request(`/api/sim/v1/scenario-runs/${admin.actor.scenarioRunId}/actions/reset`, {
    method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: '{}',
  })
  expect(reset.status, await reset.clone().text()).toBe(200)
  const lookup = await w.runtime.app.request(`/api/his/v1/command-receipts?operationId=doctor.patient.disease-pack-binding.confirm&idempotencyKey=${key}`, { headers: { cookie: w.doctor.cookie, 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! } })
  expect(lookup.status, await lookup.clone().text()).toBe(200)
  expect(commandReceiptLookupSchema.parse(await lookup.json()).response).toEqual(receipt)
  expect(await (await w.confirm(subject.patientId, body, key)).json()).toEqual(receipt)
  const current = (await w.runtime.identity.resolveSessionContext(new Headers({ cookie: w.doctor.cookie }))).actor
  expect(current.epoch).not.toBe(w.doctor.actor.epoch)
  const rejected = await w.confirm(subject.patientId, body)
  expect(rejected.status).toBe(422)
  expect(await rejected.json()).toMatchObject({ error: { code: 'PACK_BINDING_SUBJECT_MISMATCH' } })
  w.runtime.fhir.create(current, { resourceType: 'Patient', id: subject.patientId, active: true })
  const team = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => team.recordBackupDoctorTakeover(current, {
    subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId,
    organizationId: current.organizationId!, practitionerRoleId: current.practitionerRoleId!,
  }))
  const fresh = await w.read(subject.patientId)
  expect(fresh.status).toBe(200)
  expect(await fresh.json()).toEqual({ patientId: subject.patientId, items: [] })
}, 60_000)

it('封闭输入拒绝自报状态、科室、信任、确诊及无依据；护士、管理员、不可信来源与跨患者主体被拒绝', async () => {
  const w = await open()
  const a = await startCase(w)
  const b = await startCase(w)
  const body = confirmation(a.caseId)
  for (const extra of [{ status: 'active' }, { departmentCode: 'cardiology' }, { trustLevel: 'builtin' }, { sourceKind: 'confirmed-diagnosis' }, { evidence: [] }, { evidence: [{ kind: 'model-diagnosis', diagnosis: '冠心病' }] }, { evidence: [{ kind: 'clinician-assessment', note: '已核验', confirmed: true }] }]) {
    expect((await w.confirm(a.patientId, { ...body, ...extra })).status).toBe(400)
  }
  for (const email of ['triage@demo.clinmesh.local', 'admin@demo.clinmesh.local']) {
    const session = await w.login(email)
    expect((await w.preview(a.patientId, session)).status).toBe(403)
    expect((await w.exit(a.patientId, { packId: body.packId, expectedRevision: 1, reason: '转诊', fingerprint: 'a'.repeat(64) }, randomUUID(), session)).status).toBe(403)
    expect((await w.confirm(a.patientId, body, randomUUID(), await w.login(email))).status).toBe(403)
    expect((await w.read(a.patientId, await w.login(email))).status).toBe(403)
  }
  expect((await w.confirm(a.patientId, body, randomUUID(), w.doctor, 'https://untrusted.example')).status).toBe(403)
  const crossPatient = await w.confirm(b.patientId, body)
  expect(crossPatient.status).toBe(422)
  expect(await crossPatient.json()).toMatchObject({ error: { code: 'PACK_BINDING_SUBJECT_MISMATCH' } })
  expect((await w.confirm(a.patientId, { ...body, evidence: [{ kind: 'clinical-fact', factId: 'missing', sourceReference: 'Condition/missing', sourceVersion: '1' }] })).status).toBe(422)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(a.patientId)).json()).items).toEqual([])
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(b.patientId)).json()).items).toEqual([])
  const confirmed = await w.confirm(a.patientId, body)
  expect(confirmed.status).toBe(200)
  const binding = confirmPatientPackBindingResponseSchema.parse(await confirmed.json()).data.binding
  expect(binding.patientId).toBe(a.patientId)
  expect(await (await w.read(a.patientId)).json()).toEqual({ patientId: a.patientId, items: [binding] })
  expect(await (await w.read(b.patientId)).json()).toEqual({ patientId: b.patientId, items: [] })
}, 60_000)

it('仅凭触发建议不得读取或更新异常生效入组', async () => {
  const w = await open()
  const { caseId, patientId } = await startCase(w)
  const candidate = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    .findTriggerCandidates({ context: w.doctor.actor, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' }).find(row => row.packId === 'coronary-cad')!
  expect(candidate.basis.length).toBeGreaterThan(0)
  const actor = w.doctor.actor
  const time = '2026-01-01T00:00:00.000Z'
  w.runtime.database.driver.prepare(`INSERT INTO patient_pack_binding (workspace_id,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,evidence_json,revision,created_by_actor_id,updated_by_actor_id,created_at,updated_at,activated_at,activated_by_actor_id)
    VALUES (?,?,'invalid-active','enrollment',?,'coronary-cad','active','trigger-suggestion',?,1,?,?,?,?,?,?)`)
    .run(actor.workspaceId, actor.epoch, patientId, JSON.stringify([{ kind: 'trigger-suggestion', candidate }]), actor.actorId, actor.actorId, time, time, time, actor.actorId)
  for (const response of [await w.read(patientId), await w.confirm(patientId, confirmation(caseId, 1))]) {
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ error: { code: 'PACK_BINDING_EVIDENCE_INVALID' } })
  }
}, 60_000)

it('医生采信长编号外院事实后可精确确认并重读入组依据', async () => {
  const w = await open()
  const { caseId, patientId } = await startCase(w)
  const sourceReference = 'external-866'.padEnd(400, 'x')
  w.runtime.clinicalEvidence.attachExternalVisibleHistoryReader(input => input.subject.patientId !== patientId ? [] : [{
    entryId: 'history-866', sourceReference, resourceType: 'Condition', title: '合成冠心病史', clinicalDate: '2026-08-20T09:00:00+08:00',
    clinical: { title: '合成冠心病史', code: { coding: [{ code: 'I25.1', display: '冠心病' }] }, verificationStatus: { coding: [{ code: 'confirmed' }] } },
  }])
  const path = `/api/his/v1/outpatient/cases/${caseId}`
  const headers = { cookie: w.doctor.cookie, 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }
  const ledger = clinicalFactLedgerSchema.parse(await (await w.runtime.app.request(`${path}/clinical-fact-ledger`, { headers })).json())
  const fact = ledger.facts.find(row => row.provenance.recordId === sourceReference)!
  expect(fact.factId.length).toBeGreaterThan(128)
  const verified = await w.runtime.app.request(`${path}/clinical-fact-verifications`, {
    method: 'POST', headers: { ...headers, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { factId: fact.factId, expectedSourceVersion: fact.provenance.recordVersion } }),
  })
  expect(verified.status, await verified.clone().text()).toBe(200)
  const evidence = [{ kind: 'clinical-fact', factId: fact.factId, sourceReference: `Condition/${sourceReference}`, sourceVersion: fact.provenance.recordVersion }]
  const response = await w.confirm(patientId, { ...confirmation(caseId), evidence })
  expect(response.status, await response.clone().text()).toBe(200)
  const binding = confirmPatientPackBindingResponseSchema.parse(await response.json()).data.binding
  expect(binding.evidence).toMatchObject([{ basis: evidence }])
  expect(await (await w.read(patientId)).json()).toEqual({ patientId, items: [binding] })
}, 60_000)

it('交班只读及已完成责任不能确认入组；另一当前主体写权也不能使旧责任恢复写入', async () => {
  const w = await open()
  const subject = await startCase(w)
  await startCase(w)
  const cookie = await selectAdditionalDoctorRole(w.runtime, 'Synthetic-Password-Aa1!')
  const other = { cookie, actor: (await w.runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)).status).toBe(403)
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  const list = await w.runtime.app.request(`/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${subject.caseId}`, { headers: { cookie: w.doctor.cookie } })
  const assignments = z.object({ assignments: z.array(z.object({ assignmentId: z.string(), status: z.string(), practitionerRoleId: z.string().nullable() })) }).parse(await list.json()).assignments
  const active = assignments.find(row => row.status === 'active' && row.practitionerRoleId === w.doctor.actor.practitionerRoleId)!
  const transferred = await w.runtime.app.request('/api/his/v1/care-team/actions/transfer', {
    method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }, body: JSON.stringify({ input: { subjectKind: 'outpatient', subjectId: subject.caseId, expectedAssignmentId: active.assignmentId, targetPractitionerRoleId: other.actor.practitionerRoleId!, reason: '合成交班' } }),
  })
  expect(transferred.status, await transferred.clone().text()).toBe(200)
  expect((await w.read(subject.patientId)).status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId))).status).toBe(403)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)).status).toBe(200)
  w.runtime.commands.runInTransaction(() => careTeam.completeOutpatientAttending(other.actor, { caseId: subject.caseId, endedAt: '2026-12-11T00:00:00.000Z' }))
  expect((await w.read(subject.patientId, other)).status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId, 1), randomUUID(), other)).status).toBe(403)
}, 60_000)

it('真实主体科室停用阻止新确认而保留入组；模型提案／未采信事实或过期版本不能充当依据', async () => {
  const w = await open()
  const subject = await startCase(w)
  const publisher = w.runtime.moduleHost.ports.resolve(CLINICAL_REPORTED_FACTS_PORT)
  const fact = w.runtime.commands.execute({ context: w.doctor.actor, operation: 'test.synthetic-fact', input: {}, idempotencyKey: randomUUID(), expectedVersions: {}, dataSchema: clinicalReportedFactSchema }, () => ({ effects: [], data: publisher.registerInCurrentTransaction(w.doctor.actor, {
    patientId: subject.patientId, subjectKind: 'outpatient', subjectId: subject.caseId, sourceSystemId: 'clinmesh-ambient-scribe',
    category: 'laboratory', itemCode: { code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' }, presence: 'present',
    value: { rawText: '100 umol/L', normalizedValue: { value: 100, unit: 'umol/L' } }, institutionScope: 'local',
    sourceReference: 'SyntheticScribe/866'.padEnd(512, 'x'), sourceVersion: '1', sourceItemKey: 'creatinine', effectiveAt: '2026-08-24T00:00:00.000Z',
  }) })).data
  const body = { ...confirmation(subject.caseId), evidence: [{ kind: 'clinical-fact', factId: fact.reportedFactId, sourceReference: `ClinicalReportedFact/${fact.sourceReference}`, sourceVersion: '1' }] }
  expect((await w.confirm(subject.patientId, body)).status).toBe(422)
  const verified = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }, body: JSON.stringify({ input: { factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
  })
  expect(verified.status, await verified.clone().text()).toBe(200)
  clinicalFactVerificationResponseSchema.parse(await verified.json())
  expect((await w.confirm(subject.patientId, { ...body, evidence: [{ ...body.evidence[0], sourceVersion: '2' }] })).status).toBe(422)
  const accepted = await w.confirm(subject.patientId, body)
  expect(accepted.status, await accepted.clone().text()).toBe(200)
  expect(confirmPatientPackBindingResponseSchema.parse(await accepted.clone().json()).data.binding.evidence[0]).toMatchObject({ basis: body.evidence })
  const admin = await w.login('admin@demo.clinmesh.local')
  const catalog = w.runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT)
  const departmentCode = catalog.getEpochBoundPack(admin.actor.workspaceId, admin.actor.epoch)!.organization.departments[0]!.code
  const response = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', { method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'department', departmentCode }, expectedRevision: 0 }) })
  expect(response.status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId, 1))).status).toBe(404)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]?.revision).toBe(1)
}, 60_000)

it('获授权智能体可查询入组但不能确认或退出，跨工作区患者输入不返回其他工作区状态', async () => {
  const w = await open()
  const subject = await startCase(w)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId))).status).toBe(200)
  const admin = await w.login('admin@demo.clinmesh.local')
  const headers = new Headers({ cookie: admin.cookie, origin: 'http://localhost', 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! })
  const client = await w.runtime.identity.createAgentClient(headers, { name: '合成入组只读代理' }, randomUUID())
  for (const purpose of ['assist', 'evaluation'] as const) {
    await expect(w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.exit'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose, ttlSeconds: 3600 }, randomUUID())).rejects.toMatchObject({ code: 'OPERATION_IDENTITY_NOT_ALLOWED' })
    await expect(w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.confirm'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose, ttlSeconds: 3600 }, randomUUID())).rejects.toMatchObject({ code: 'OPERATION_IDENTITY_NOT_ALLOWED' })
  }
  const grant = await w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.read'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose: 'assist', ttlSeconds: 3600 }, randomUUID())
  const read = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings`, { headers: { authorization: `Bearer ${grant.token}` } })
  expect(read.status, await read.clone().text()).toBe(200)
  const before = readPatientPackBindingsResponseSchema.parse(await read.json())
  expect(before.items).toMatchObject([{ status: 'active', revision: 1 }])
  const write = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings/confirm`, { method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ input: confirmation(subject.caseId, 1) }) })
  expect(write.status).toBe(403)
  w.assign(subject.patientId)
  const { packId, revision, fingerprint } = exitImpactResponseSchema.parse(await (await w.preview(subject.patientId)).json())
  const exit = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings/exit`, {
    method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { packId, expectedRevision: revision, fingerprint, reason: '患者转诊' } }),
  })
  expect(exit.status).toBe(403)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())).toEqual(before)
  const { database, fhir } = w.runtime
  const original = w.doctor.actor
  const scope = { workspaceId: 'other-866', epoch: original.epoch, scenarioRunId: 'run-other-866', scenarioId: 'synthetic', workspaceName: '另一工作区' }
  new WorkspaceRepository(database).install(scope)
  database.driver.prepare(`INSERT INTO scenario_epoch_state VALUES (?,?,?,?,1,'2026-08-24T00:00:00.000Z',1,'initial')`).run(scope.workspaceId, scope.epoch, scope.scenarioRunId, scope.scenarioId)
  const registrar = await w.login('registrar@demo.clinmesh.local')
  database.driver.prepare("UPDATE workspace_membership SET status='suspended' WHERE workspace_id=? AND actor_id=?").run(original.workspaceId, registrar.actor.actorId)
  database.driver.prepare(`INSERT INTO workspace_membership SELECT 'other-member', ?, user_id, ?, 'active', created_at FROM workspace_membership WHERE workspace_id=? AND actor_id=?`).run(scope.workspaceId, original.actorId, original.workspaceId, registrar.actor.actorId)
  database.driver.prepare('INSERT INTO practitioner_role_binding SELECT ?,practitioner_role_id,practitioner_id,role_code,organization_id,location_id,active FROM practitioner_role_binding WHERE workspace_id=? AND practitioner_role_id=?').run(scope.workspaceId, original.workspaceId, original.practitionerRoleId!)
  database.driver.prepare("INSERT INTO membership_practitioner_role VALUES ('other-member',?,?)").run(scope.workspaceId, original.practitionerRoleId!)
  for (const [type, id] of [['Organization', original.organizationId!], ['Location', original.locationId!], ['Practitioner', original.practitionerId!], ['PractitionerRole', original.practitionerRoleId!]] as const) {
    fhir.create(scope, fhir.read(original, type, id))
  }
  fhir.create(scope, { resourceType: 'Patient', id: subject.patientId, active: true })
  const other = await w.login('registrar@demo.clinmesh.local')
  expect(other.actor.workspaceId).toBe(scope.workspaceId)
  const denied = await w.read(subject.patientId, other)
  expect(denied.status).toBe(403)
  expect(await denied.json()).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })
  const mismatch = await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)
  expect(mismatch.status).toBe(422)
  expect(await mismatch.json()).toMatchObject({ error: { code: 'PACK_BINDING_SUBJECT_MISMATCH' } })
  const team = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => team.recordBackupDoctorTakeover(other.actor, {
    subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId,
    organizationId: other.actor.organizationId!, practitionerRoleId: other.actor.practitionerRoleId!,
  }))
  expect(await (await w.read(subject.patientId, other)).json()).toEqual({ patientId: subject.patientId, items: [] })
  database.driver.prepare(`INSERT INTO patient_pack_binding (workspace_id,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,evidence_json,revision,activated_at,activated_by_actor_id,created_by_actor_id,updated_by_actor_id,created_at,updated_at)
    SELECT ?,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,json_set(evidence_json,'$[0].reason','另一工作区'),7,activated_at,activated_by_actor_id,created_by_actor_id,updated_by_actor_id,created_at,updated_at FROM patient_pack_binding WHERE workspace_id=? AND patient_id=?`).run(scope.workspaceId, original.workspaceId, subject.patientId)
  const otherRead = await w.read(subject.patientId, other)
  expect(otherRead.status).toBe(200)
  const isolated = readPatientPackBindingsResponseSchema.parse(await otherRead.json())
  expect(isolated.items).toMatchObject([{ revision: 7, evidence: [{ reason: '另一工作区' }] }])
  const updated = await w.confirm(subject.patientId, confirmation(subject.caseId, 1))
  expect(updated.status).toBe(200)
  const binding = confirmPatientPackBindingResponseSchema.parse(await updated.json()).data.binding
  expect(binding.revision).toBe(2)
  expect(await (await w.read(subject.patientId)).json()).toEqual({ patientId: subject.patientId, items: [binding] })
  expect(await (await w.read(subject.patientId, other)).json()).toEqual(isolated)
}, 60_000)

it('不同主体病例开关不覆盖入组；建议和退出记录可明确确认，非法持久 JSON 拒绝读取', async () => {
  const w = await open()
  const subject = await startCase(w)
  const confirmed = await w.confirm(subject.patientId, confirmation(subject.caseId))
  expect(confirmed.status).toBe(200)
  const original = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())
  const disableCasePack = async (caseId: string, note?: string) => {
    const toggle = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/toggle`, {
      method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json',
        'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! },
      body: JSON.stringify({ input: { overrideMode: 'disabled', expectedVersion: 0, note } }),
    })
    expect(toggle.status, await toggle.clone().text()).toBe(200)
    expect(diseasePackToggleResponseSchema.parse(await toggle.json()).data.bindingStatus).toBe('disabled')
  }
  await disableCasePack(subject.caseId, '仅停用本次就诊')
  expect(await (await w.read(subject.patientId)).json()).toEqual(original)
  const catalog = registrationCatalogSchema.parse(await (await w.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: (await w.login('registrar@demo.clinmesh.local')).cookie } })).json())
  const departmentId = 'department-other-866'
  expect(departmentId).not.toBe(catalog.departments[0]!.id)
  w.runtime.fhir.create(w.doctor.actor, { resourceType: 'Organization', id: departmentId, active: true, name: '合成第二科室', partOf: { reference: `Organization/${w.doctor.actor.organizationId}` } })
  w.runtime.database.driver.prepare(`INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES (?,?,?,'department','other-866','合成第二科室','Synthetic')`).run(w.doctor.actor.workspaceId, w.doctor.actor.epoch, departmentId)
  w.runtime.database.driver.prepare("UPDATE outpatient_case SET status='completed' WHERE case_id=?").run(subject.caseId)
  const second = directIntakeResponseSchema.parse(await w.post('doctor@demo.clinmesh.local', '/api/his/v1/outpatient/cases/actions/direct-intake', {
    patientId: subject.patientId, departmentId, locationId: catalog.locations[0]!.id, initialStatus: 'first-visit', intakeSource: 'direct-intake',
  }, { ['Patient/' + subject.patientId]: '1' })).data
  expect(second.patientId).toBe(subject.patientId)
  expect(second.caseId).not.toBe(subject.caseId)
  await disableCasePack(second.caseId)
  expect(await (await w.read(subject.patientId)).json()).toEqual(original)
  const candidate = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).findTriggerCandidates({ context: w.doctor.actor, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' }).find(row => row.packId === 'coronary-cad')!
  expect(candidate).toBeDefined()
  const sourceEvidence = { kind: 'trigger-suggestion', candidate }
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET status='suggested',source_kind='trigger-suggestion',evidence_json=?,activated_at=NULL,activated_by_actor_id=NULL,revision=revision+1 WHERE workspace_id=? AND epoch=? AND patient_id=? AND binding_kind='enrollment'").run(JSON.stringify([sourceEvidence]), w.doctor.actor.workspaceId, w.doctor.actor.epoch, subject.patientId)
  const suggestion = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]!
  expect(suggestion).toMatchObject({ status: 'suggested', revision: 2 })
  const accepted = await w.confirm(subject.patientId, confirmation(second.caseId, 2))
  expect(accepted.status).toBe(200)
  const active = confirmPatientPackBindingResponseSchema.parse(await accepted.json()).data.binding
  expect(active).toMatchObject({ bindingId: suggestion.bindingId, status: 'active', revision: 3 })
  expect(active.evidence).toContainEqual(sourceEvidence)
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET status='exited',exited_at=?,exited_by_actor_id=?,exit_reason='合成已退出记录',affected_plans_json='[]',revision=revision+1 WHERE binding_id=?").run(active.updatedAt, w.doctor.actor.actorId, active.bindingId)
  const exited = await w.confirm(subject.patientId, confirmation(second.caseId, 4))
  expect(exited.status).toBe(200)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]).toMatchObject({ status: 'active', revision: 5 })
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET evidence_json='[{\"kind\":\"model-diagnosis\",\"arbitrary\":true}]',revision=revision+1 WHERE binding_id=?").run(active.bindingId)
  expect((await w.read(subject.patientId)).status).toBe(400)
}, 60_000)

it('患者责任所属科室的明确停用不能被全院启用绕过，科室来自责任记录', async () => {
  const w = await open()
  const subject = await startCase(w)
  const department = w.runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT).getEpochBoundPack(w.doctor.actor.workspaceId, w.doctor.actor.epoch)!.organization.departments[0]!
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => careTeam.recordBackupDoctorTakeover(w.doctor.actor, { subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId, organizationId: department.id, practitionerRoleId: w.doctor.actor.practitionerRoleId! }))
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', { method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'department', departmentCode: department.code }, expectedRevision: 0 }) })
  expect(disabled.status).toBe(200)
  expect((await w.confirm(subject.patientId, { ...confirmation(subject.caseId), responsibility: { kind: 'patient', id: subject.patientId } })).status).toBe(404)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items).toEqual([])
}, 60_000)

it('患者可读和其他就诊写权不能替代患者责任；既有患者接管责任可在无当前就诊时确认', async () => {
  const w = await open()
  const subject = await startCase(w)
  const body = { ...confirmation(subject.caseId), responsibility: { kind: 'patient', id: subject.patientId } }
  expect((await w.read(subject.patientId)).status).toBe(200)
  expect((await w.confirm(subject.patientId, body)).status).toBe(403)
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => careTeam.recordBackupDoctorTakeover(w.doctor.actor, {
    subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId,
    organizationId: w.doctor.actor.organizationId!, practitionerRoleId: w.doctor.actor.practitionerRoleId!, sourceReference: 'SyntheticEscalation/866',
  }))
  const response = await w.confirm(subject.patientId, body)
  expect(response.status, await response.clone().text()).toBe(200)
  expect(confirmPatientPackBindingResponseSchema.parse(await response.json()).data.binding.evidence.find(entry => entry.kind === 'clinician-confirm')?.responsibility).toEqual(body.responsibility)
}, 60_000)
