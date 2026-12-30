import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, NON_AUTHORITATIVE_STATE_TABLES, openClinMeshDatabase, restoreDatabase, type ClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { FhirRepository, getTableOwner, WorkspaceRepository } from '../src/kernel/index.ts'
import { DiseasePackVersionRepository } from '../src/modules/clinical-evidence/infra/disease-pack-version-repository.ts'
import { installedDiseasePackVersionSchema } from '@clinmesh/contracts/disease-pack'
import { runDiseasePackArtifactExam } from '../src/disease-pack-exam.ts'
import { assembleDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const roots: string[] = []
const databases: ClinMeshDatabase[] = []
afterEach(() => { for (const db of databases.splice(0)) if (db.driver.open) db.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const scope = { workspaceId: 'w866', epoch: 'e866', scenarioRunId: 'r866', scenarioId: 'synthetic', workspaceName: '合成迁移工作区' }
const time = '2026-12-11T00:00:00.000Z'
const migration = '0163_patient-pack-binding.sql'
function seed(db: ClinMeshDatabase) {
  db.driver.prepare("UPDATE registration_number_authority SET authority_id='00000000-0000-4000-8000-000000000866'").run()
  new WorkspaceRepository(db).install({ ...scope, createdAt: time })
  db.driver.prepare("INSERT INTO workspace_actor (workspace_id,actor_id,kind,status,created_at) VALUES (?, 'doctor', 'human', 'active', ?)").run(scope.workspaceId, time)
  new FhirRepository(db, { now: () => new Date(time) }).create(scope, { resourceType: 'Patient', id: 'p866', active: true })
}
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-866-migration-'))
  roots.push(root)
  const open = (name: string) => { const db = openClinMeshDatabase({ databasePath: join(root, name), busyTimeoutMs: 5000 }); databases.push(db); return db }
  const prior = join(root, 'prior')
  mkdirSync(prior)
  const source = new URL('../drizzle', import.meta.url).pathname
  for (const file of readdirSync(source).filter(file => file.endsWith('.sql') && file < migration)) copyFileSync(join(source, file), join(prior, file))
  const db = open('old.sqlite')
  applyMigrations(db, prior)
  seed(db)
  const base = artifactExamFixture()
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [] })))
  const artifact = assembleDiseasePackArtifact(files)
  const exam = await runDiseasePackArtifactExam(artifact, { asOf: time })
  const version = installedDiseasePackVersionSchema.parse({ packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash,
    publisher: artifact.manifest.publisher, signingKeyId: null, trustLevel: 'dev-unsigned', manifest: artifact.manifest, signature: null,
    compatibility: { compatible: true, platformVersion: '0.0.0', packDependencies: [], terminologyDependencies: [], referenceDataDependencies: [] },
    examResult: exam, operatorLocks: artifact.manifest.operators.map(op => ({ id: op.id, version: op.version, implementationSha256: op.sha256 })),
    artifactKey: `disease-packs/${artifact.contentHash}.tar.gz`, installedByActorId: 'doctor', installedAt: time })
  const manifestJson = Buffer.from(artifact.files.get('manifest.json')!).toString('utf8')
  new DiseasePackVersionRepository(db).register(scope.workspaceId, version, manifestJson)
  return { root, db, open, version, manifestJson }
}
function insert(db: ClinMeshDatabase, overrides: Record<string, unknown> = {}) {
  const values = { workspace_id: scope.workspaceId, epoch: scope.epoch, binding_id: 'enrollment', binding_kind: 'enrollment', patient_id: 'p866', pack_id: 'independent-exam',
    status: 'active', source_kind: 'clinician-confirm', evidence_json: '[]', revision: 1, activated_at: time, activated_by_actor_id: 'doctor',
    created_by_actor_id: 'doctor', updated_by_actor_id: 'doctor', created_at: time, updated_at: time, ...overrides }
  return db.driver.prepare(`INSERT INTO patient_pack_binding (${Object.keys(values).join(',')}) VALUES (${Object.keys(values).map(() => '?').join(',')})`).run(...Object.values(values))
}
it('0163 保真升级旧覆盖／退出／阶段数据，新库与恢复具有相同表、索引、外键和权威状态哈希', async () => {
  const { root, db, open, version, manifestJson } = await setup()
  const legacyTables = ['disease_pack_activation_override', 'disease_pack_exit_state', 'disease_pack_stage_audit']
  db.driver.exec(`INSERT INTO disease_pack_stage_audit VALUES ('w866','e866','legacy','outpatient','old-case','independent-exam',NULL,'initial','doctor','${time}')`)
  const prior = legacyTables.map(table => db.driver.prepare(`SELECT * FROM ${table}`).all())
  expect(applyMigrations(db)).toEqual({ applied: [migration, '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'], schemaVersion: expectedSchemaVersion() })
  expect(legacyTables.map(table => db.driver.prepare(`SELECT * FROM ${table}`).all())).toEqual(prior)
  expect(db.driver.pragma('foreign_key_list(disease_pack_stage_audit)')).toEqual([])
  expect(db.driver.prepare("SELECT name FROM pragma_index_list('disease_pack_stage_audit') ORDER BY name").all()).toEqual([
    { name: 'disease_pack_stage_audit_lookup' }, { name: 'sqlite_autoindex_disease_pack_stage_audit_1' },
  ])
  db.driver.exec('SAVEPOINT stages')
  const stage = db.driver.prepare(`INSERT INTO disease_pack_stage_audit VALUES ('w866','e866',?,?,'s','independent-exam',NULL,'initial','retired','${time}')`)
  for (const kind of ['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure']) stage.run(kind, kind)
  expect(() => stage.run('patient', 'inpatient')).toThrow(/UNIQUE/)
  expect(() => stage.run('other', 'other')).toThrow(/CHECK/)
  db.driver.exec('ROLLBACK TO stages; RELEASE stages')
  expect(getTableOwner('patient_pack_binding')).toBe('clinical-evidence')
  expect(NON_AUTHORITATIVE_STATE_TABLES.has('patient_pack_binding')).toBe(false)
  const fresh = open('fresh.sqlite')
  applyMigrations(fresh)
  const schema = (database: ClinMeshDatabase) => database.driver.prepare("SELECT type,name,sql FROM sqlite_schema WHERE tbl_name='patient_pack_binding' ORDER BY type,name").all()
  expect(schema(fresh)).toEqual(schema(db))
  expect(db.driver.prepare("SELECT strict FROM pragma_table_list WHERE name='patient_pack_binding'").get()).toEqual({ strict: 1 })
  const indexes = db.driver.prepare("SELECT name FROM pragma_index_list('patient_pack_binding') WHERE origin='c' ORDER BY name").all()
  expect(indexes).toEqual(['patient_pack_binding_enrollment_unique', 'patient_pack_binding_patient_idx', 'patient_pack_binding_review_idx', 'patient_pack_binding_subject_unique'].map(name => ({ name })))
  const before = canonicalStateHash(db)
  insert(db)
  expect(canonicalStateHash(db)).not.toBe(before)
  seed(fresh)
  seedPatientChannelPrincipals(fresh)
  new DiseasePackVersionRepository(fresh).register(scope.workspaceId, version, manifestJson)
  fresh.driver.exec(`INSERT INTO disease_pack_stage_audit VALUES ('w866','e866','legacy','outpatient','old-case','independent-exam',NULL,'initial','doctor','${time}')`)
  insert(fresh)
  expect(canonicalStateHash(fresh)).toBe(canonicalStateHash(db))
  const backupPath = join(root, 'backup.sqlite')
  const backup = await backupDatabase(db, backupPath)
  expect(await restoreDatabase({ authorityDatabasePath: db.databasePath, backupPath, destinationPath: join(root, 'restored.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })).toEqual(backup)
  const restored = open('restored.sqlite')
  expect(schema(restored)).toEqual(schema(db))
  expect(restored.driver.prepare('SELECT * FROM patient_pack_binding').all()).toEqual(db.driver.prepare('SELECT * FROM patient_pack_binding').all())
  expect(canonicalStateHash(restored)).toBe(backup.canonicalStateHash)
  expect(restored.driver.pragma('foreign_key_check')).toEqual([])
  expect(restored.diagnostics().integrity).toBe('ok')
}, 60_000)
it('两类绑定严格互斥；患者／版本／署名外键、唯一性、JSON、业务时间及逐号修订均受数据库守卫', async () => {
  const { db, version } = await setup()
  applyMigrations(db)
  for (const invalid of [
    { binding_kind: 'unknown' }, { patient_id: 'missing' }, { patient_resource_type: 'Observation' }, { epoch: 'missing' },
    { workspace_id: 'missing' }, { created_by_actor_id: 'missing' }, { updated_by_actor_id: 'missing' }, { activated_by_actor_id: 'missing' },
    { subject_kind: 'outpatient', subject_id: 'c' }, { pack_version: version.packVersion }, { decision_choices_json: '{"choice":"x"}' },
    { status: 'adopted' }, { status: 'disabled' }, { status: 'suggested' }, { evidence_json: '{}' }, { evidence_json: 'broken' },
    { review_json: '[]' }, { legacy_provenance_json: '[]' }, { affected_plans_json: '{}' }, { revision: 0 }, { revision: 'bad' },
    { activated_at: 'bad-date' }, { updated_at: '2026-12-10T00:00:00.000Z' }, { status: 'exited' },
  ]) expect(() => insert(db, invalid), JSON.stringify(invalid)).toThrow()
  insert(db)
  expect(() => insert(db, { binding_id: 'duplicate' })).toThrow(/UNIQUE/)
  const subject = { binding_id: 'subject', binding_kind: 'subject', subject_kind: 'care-plan', subject_id: 'plan', pack_version: version.packVersion,
    status: 'adopted', activated_at: null, activated_by_actor_id: null }
  for (const invalid of [{ pack_version: null }, { pack_version: 'missing' }, { subject_kind: null }, { subject_id: null }, { status: 'active' }, { exited_at: time }, { affected_plans_json: '[]' }, { subject_kind: 'patient', subject_id: 'other' }]) {
    expect(() => insert(db, { ...subject, ...invalid }), JSON.stringify(invalid)).toThrow()
  }
  insert(db, subject)
  expect(() => insert(db, { ...subject, binding_id: 'duplicate-subject' })).toThrow(/UNIQUE/)
  for (const kind of ['outpatient', 'inpatient', 'patient', 'diagnostic-closure']) insert(db, { ...subject, binding_id: kind, subject_kind: kind, subject_id: kind === 'patient' ? 'p866' : kind })
  insert(db, { binding_id: 'suggestion', pack_id: 'another-pack', status: 'suggested', activated_at: null, activated_by_actor_id: null })
  for (const assignment of ["revision=revision", "revision=revision+2", "patient_id='missing', revision=revision+1", "subject_id='changed', revision=revision+1", "created_by_actor_id='missing', revision=revision+1"]) {
    expect(() => db.driver.exec(`UPDATE patient_pack_binding SET ${assignment} WHERE binding_id='enrollment'`)).toThrow('PACK_BINDING_REV_CONFLICT')
  }
  db.driver.exec("UPDATE patient_pack_binding SET revision=revision+1, status='exited', exited_at='2026-12-12T00:00:00.000Z', exited_by_actor_id='doctor', exit_reason='合成退出约束', affected_plans_json='[]' WHERE binding_id='enrollment'")
  expect(db.driver.pragma('foreign_key_check')).toEqual([])
  expect(db.diagnostics().integrity).toBe('ok')
}, 60_000)
