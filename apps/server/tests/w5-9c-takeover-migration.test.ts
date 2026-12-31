import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { afterEach, expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase,
  type ClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { allocateRegistrationNumber, readRegistrationNumberState } from '../src/infrastructure/sqlite/registration-numbering.ts'

const directories: string[] = []
const databases: ClinMeshDatabase[] = []
afterEach(() => {
  for (const database of databases.splice(0)) if (database.driver.open) database.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('0157 保留旧发行行和索引，精确 STRICT 日志约束及 canonical 在新建、升级、备份恢复后成立', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-832-migration-'))
  directories.push(directory)
  const open = (name: string) => {
    const database = openClinMeshDatabase({ databasePath: join(directory, name), busyTimeoutMs: 5000 })
    databases.push(database)
    return database
  }
  const prior = join(directory, 'prior')
  mkdirSync(prior)
  const drizzle = fileURLToPath(new URL('../drizzle', import.meta.url))
  for (const file of readdirSync(drizzle).filter(file => file.endsWith('.sql') && file < '0157_registration-authority-takeover.sql')) {
    copyFileSync(join(drizzle, file), join(prior, file))
  }
  const old = open('old.sqlite')
  applyMigrations(old, prior)
  expect(old.driver.transaction(() => allocateRegistrationNumber(old, '2026-12-10')).immediate()).toBe('CM-OP-20261210-000001')
  const authority = z.object({ singleton: z.literal(1), authority_id: z.uuid(), status: z.string(), counters_hash: z.string() }).strict()
    .parse(old.driver.prepare('SELECT * FROM registration_number_authority').get())
  const counters = old.driver.prepare('SELECT * FROM registration_number_counter').all()
  const indexes = old.driver.prepare("SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='registration_number_authority'").all()
  expect(applyMigrations(old)).toEqual({ applied: ['0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'], schemaVersion: expectedSchemaVersion() })
  expect(old.driver.prepare('SELECT * FROM registration_number_authority').get()).toEqual({ ...authority, recovery_generation: null })
  expect(old.driver.prepare('SELECT * FROM registration_number_counter').all()).toEqual(counters)
  expect(old.driver.prepare("SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='registration_number_authority'").all()).toEqual(indexes)
  expect(readRegistrationNumberState(old).recoveryGeneration).toBeNull()
  for (const table of ['registration_number_authority', 'registration_authority_takeover_log']) {
    expect(old.driver.prepare('SELECT strict FROM pragma_table_list WHERE name=?').get(table)).toEqual({ strict: 1 })
  }
  expect(old.driver.pragma('foreign_key_list(registration_authority_takeover_log)')).toEqual([])
  expect(old.driver.prepare("SELECT name FROM sqlite_schema WHERE name='registration_authority_takeover_log_previous_idx'").get()).toBeDefined()
  const row = {
    takeover_id: '00000000-0000-4000-8000-000000000003', previous_authority_id: authority.authority_id,
    new_authority_id: '00000000-0000-4000-8000-000000000002', recovery_generation: '00000000-0000-4000-8000-000000000002',
    backup_source: '00000000-0000-4000-8000-000000000004', main_backup_sha256: 'a'.repeat(64), source_state_hash: 'b'.repeat(64), protected_state_hash: 'c'.repeat(64),
    reason: '合成损毁', isolation_confirmation: '运维甲 / SYN-832：隔离封存，唯一接管', range_start_date: '2026-12-10', range_end_date: '2026-12-12',
    executed_at: '2026-12-12T00:00:00.000Z', executed_by: '合成运维',
  }
  const insert = (changes: Record<string, unknown> = {}) => {
    const value = { ...row, ...changes }
    old.driver.prepare(`INSERT INTO registration_authority_takeover_log (${Object.keys(value).join(',')}) VALUES (${Object.keys(value).map(() => '?').join(',')})`)
      .run(...Object.values(value))
  }
  const hash = canonicalStateHash(old)
  insert()
  expect(canonicalStateHash(old)).not.toBe(hash)
  for (const changes of [
    { takeover_id: ' ' }, { reason: ' ' }, { isolation_confirmation: '' }, { backup_source: '' }, { executed_by: '' },
    { previous_authority_id: '00000000-0000-4000-8000-000000000005' }, { previous_authority_id: 'short' }, { recovery_generation: row.previous_authority_id },
    { main_backup_sha256: 'A'.repeat(64) }, { source_state_hash: 'bad' }, { protected_state_hash: 'g'.repeat(64) },
    { range_start_date: '2026-02-30' }, { range_end_date: '2026-12-09' }, { executed_at: 'invalid' },
    { new_authority_id: 'short', recovery_generation: 'short' }, { reason: new Uint8Array([1]) },
  ]) {
    expect(() => insert({ takeover_id: 'invalid', new_authority_id: '00000000-0000-4000-8000-000000000005',
      recovery_generation: '00000000-0000-4000-8000-000000000005', ...changes }), JSON.stringify(changes)).toThrow()
  }
  expect(() => insert({ takeover_id: 'duplicate' })).toThrow(/UNIQUE constraint/)
  old.driver.prepare('UPDATE registration_number_authority SET authority_id=?, recovery_generation=?')
    .run(row.new_authority_id, row.recovery_generation)
  expect(readRegistrationNumberState(old).recoveryGeneration).toBe(row.recovery_generation)
  const fresh = open('fresh.sqlite')
  applyMigrations(fresh)
  expect(readRegistrationNumberState(fresh).recoveryGeneration).toBeNull()
  expect(fresh.driver.pragma('foreign_key_check')).toEqual([])
  const backup = join(directory, 'backup.sqlite')
  const snapshot = await backupDatabase(old, backup)
  const destination = join(directory, 'restored.sqlite')
  expect(await restoreDatabase({ authorityDatabasePath: old.databasePath, backupPath: backup, destinationPath: destination,
    busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
  const restored = open('restored.sqlite')
  expect(canonicalStateHash(restored)).toBe(snapshot.canonicalStateHash)
  expect(restored.driver.pragma('foreign_key_check')).toEqual([])
  expect(restored.diagnostics().integrity).toBe('ok')
})
