import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase, type ClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { DiseasePackEnablementRepository } from '../src/modules/clinical-evidence/infra/disease-pack-enablement-repository.ts'
import { DiseasePackVersionRepository } from '../src/modules/clinical-evidence/infra/disease-pack-version-repository.ts'
import { installedDiseasePackVersionSchema } from '@clinmesh/contracts/disease-pack'
import { runDiseasePackArtifactExam } from '../src/disease-pack-exam.ts'
import { assembleDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const directories: string[] = []
const databases: ClinMeshDatabase[] = []
afterEach(() => { for (const db of databases.splice(0)) if (db.driver.open) db.close(); for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })

it('0160 新建、旧库升级和备份恢复保留旧激活数据，工作区级 STRICT 版本不可更新/删除且参与权威哈希', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-841-migration-'))
  directories.push(root)
  const open = (name: string) => { const db = openClinMeshDatabase({ databasePath: join(root, name), busyTimeoutMs: 5000 }); databases.push(db); return db }
  const prior = join(root, 'prior')
  mkdirSync(prior)
  const migrations = new URL('../drizzle', import.meta.url).pathname
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql') && file < '0160_disease-pack-version.sql')) copyFileSync(join(migrations, file), join(prior, file))
  const old = open('old.sqlite')
  applyMigrations(old, prior)
  const scope = { workspaceId: 'workspace-841', epoch: 'epoch-841', scenarioRunId: 'run-841', scenarioId: 'synthetic-841', workspaceName: '合成迁移工作区' }
  new WorkspaceRepository(old).install(scope)
  old.driver.exec("INSERT INTO workspace_actor (workspace_id,actor_id,kind,status,created_at) VALUES ('workspace-841','admin-841','human','active','2026-12-10T00:00:00.000Z')")
  old.driver.exec("INSERT INTO disease_pack_registry_activation VALUES ('workspace-841','epoch-841','legacy-pack','legacy-version','legacy-fingerprint',NULL,'admin-841','2026-12-10T00:00:00.000Z','原激活保留')")
  const legacy = old.driver.prepare('SELECT * FROM disease_pack_registry_activation').all()
  expect(applyMigrations(old)).toEqual({ applied: ['0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'], schemaVersion: expectedSchemaVersion() })
  expect(old.driver.prepare('SELECT * FROM disease_pack_registry_activation').all()).toEqual(legacy)
  const fresh = open('fresh.sqlite')
  applyMigrations(fresh)
  expect(fresh.driver.prepare("SELECT strict FROM pragma_table_list WHERE name='disease_pack_version'").get()).toEqual({ strict: 1 })
  const base = artifactExamFixture()
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [] })))
  const artifact = assembleDiseasePackArtifact(files)
  const examResult = await runDiseasePackArtifactExam(artifact, { asOf: '2026-12-10T08:00:00.000Z' })
  const version = installedDiseasePackVersionSchema.parse({ packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash,
    publisher: artifact.manifest.publisher, signingKeyId: null, trustLevel: 'dev-unsigned', manifest: artifact.manifest, signature: null,
    compatibility: { compatible: true, platformVersion: '0.0.0', packDependencies: [], terminologyDependencies: [], referenceDataDependencies: [] },
    examResult, operatorLocks: artifact.manifest.operators.map(op => ({ id: op.id, version: op.version, implementationSha256: op.sha256 })),
    artifactKey: `disease-packs/${artifact.contentHash}.tar.gz`, installedByActorId: 'admin-841', installedAt: '2026-12-10T08:00:00.000Z' })
  const repository = new DiseasePackVersionRepository(old)
  const before = canonicalStateHash(old)
  repository.register(scope.workspaceId, version, Buffer.from(artifact.files.get('manifest.json')!).toString('utf8'))
  expect(canonicalStateHash(old)).not.toBe(before)
  expect(repository.list(scope.workspaceId).map(row => row.version)).toEqual([version])
  expect(() => old.driver.exec('UPDATE disease_pack_version SET pack_version=pack_version')).toThrow('PACK_VERSION_IMMUTABLE')
  expect(() => old.driver.exec('DELETE FROM disease_pack_version')).toThrow('PACK_VERSION_IMMUTABLE')
  const enablements = new DiseasePackEnablementRepository(old)
  const enabled = { scope: { kind: 'hospital' as const }, packId: version.packId, packVersion: version.packVersion, status: 'enabled' as const,
    revision: 1, enabledByActorId: 'admin-841', enabledAt: '2026-12-10T08:00:00.000Z', disabledByActorId: null, disabledAt: null, note: null }
  const versionHash = canonicalStateHash(old)
  enablements.save(scope.workspaceId, enabled, 0)
  expect(canonicalStateHash(old)).not.toBe(versionHash)
  expect(enablements.list(scope.workspaceId)).toEqual([enabled])
  expect(() => enablements.save(scope.workspaceId, enabled, 0)).toThrowError(expect.objectContaining({ code: 'PACK_ENABLEMENT_REV_CONFLICT' }))
  expect(() => old.driver.exec('DELETE FROM disease_pack_enablement')).toThrow('PACK_ENABLEMENT_RETAINED')
  expect(() => old.driver.exec('UPDATE disease_pack_enablement SET revision=revision')).toThrow('PACK_ENABLEMENT_REV_CONFLICT')
  expect(() => old.driver.exec("UPDATE disease_pack_enablement SET pack_version='missing',revision=revision+1")).toThrow('FOREIGN KEY constraint failed')
  expect(() => old.driver.exec("UPDATE disease_pack_enablement SET enabled_by_actor_id=NULL,revision=revision+1")).toThrow('PACK_ENABLEMENT_ACTOR_REQUIRED')
  expect(old.driver.prepare("SELECT strict FROM pragma_table_list WHERE name='disease_pack_enablement'").get()).toEqual({ strict: 1 })
  expect(fresh.driver.prepare("SELECT strict FROM pragma_table_list WHERE name='disease_pack_enablement'").get()).toEqual({ strict: 1 })
  expect(old.driver.prepare("SELECT name FROM pragma_index_list('disease_pack_enablement') WHERE name='disease_pack_enablement_pack_idx'").get()).toEqual({ name: 'disease_pack_enablement_pack_idx' })
  expect(old.driver.pragma('foreign_key_check')).toEqual([])
  const backup = join(root, 'backup.sqlite')
  const snapshot = await backupDatabase(old, backup)
  expect(await restoreDatabase({ authorityDatabasePath: old.databasePath, backupPath: backup, destinationPath: join(root, 'restored.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
  const restored = open('restored.sqlite')
  expect(new DiseasePackVersionRepository(restored).list(scope.workspaceId).map(row => row.version)).toEqual([version])
  expect(restored.driver.prepare('SELECT * FROM disease_pack_registry_activation').all()).toEqual(legacy)
  expect(new DiseasePackEnablementRepository(restored).list(scope.workspaceId)).toEqual([enabled])
  expect(canonicalStateHash(restored)).toBe(snapshot.canonicalStateHash)
  expect(restored.driver.pragma('foreign_key_check')).toEqual([])
  expect(restored.diagnostics().integrity).toBe('ok')
}, 60_000)
