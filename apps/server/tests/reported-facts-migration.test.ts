import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, NON_AUTHORITATIVE_STATE_TABLES,
  openClinMeshDatabase, restoreDatabase, type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { getTableOwner } from '../src/kernel/index.ts'

const migration = '0159_clinical-reported-facts.sql'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

async function setup(legacy = false) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-reported-facts-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const database = openClinMeshDatabase({ databasePath: join(directory, 'hospital.sqlite'), busyTimeoutMs: 5000 })
  cleanups.push(async () => database.close())
  if (legacy) {
    const prior = join(directory, 'migrations')
    await mkdir(prior)
    const source = resolve(import.meta.dirname, '../drizzle')
    for (const file of await readdir(source)) {
      if (file < migration && file.endsWith('.sql')) await copyFile(join(source, file), join(prior, file))
    }
    applyMigrations(database, prior)
  } else applyMigrations(database)
  database.driver.exec(`
    UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000823' WHERE singleton = 1;
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at) VALUES ('w', '合成测试', 'e', 1, '2026-08-24T00:00:00.000Z');
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at) VALUES ('w', 'e', 'active', 'synthetic', '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z');
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at) VALUES ('w', 'publisher', 'system', 'active', '2026-08-24T00:00:00.000Z');
  `)
  return { database, directory }
}

function insert(database: ClinMeshDatabase, overrides: Record<string, unknown> = {}) {
  const values = {
    workspace_id: 'w', epoch: 'e', reported_fact_id: 'fact-1', patient_id: 'patient-1', subject_kind: 'patient', subject_id: 'patient-1',
    source_system_id: 'clinmesh-previsit-intake', category: 'laboratory', item_code: '2160-0', item_system: 'http://loinc.org', item_display: '血清肌酐',
    presence: 'present', value_json: '{"rawText":"100 umol/L","normalizedValue":{"value":100,"unit":"umol/L"}}', institution_scope: 'local',
    source_reference: 'Previsit/round-1', source_version: '1', source_item_key: 'creatinine', supersedes_reported_fact_id: null,
    effective_at: '2026-08-24T00:00:00.000Z', registered_by_actor_id: 'publisher', registered_at: '2026-08-24T00:00:00.000Z',
    ...overrides,
  }
  return database.driver.prepare(`INSERT INTO clinical_reported_fact (${Object.keys(values).join(', ')}) VALUES (${Object.keys(values).map(() => '?').join(', ')})`)
    .run(...Object.values(values))
}

it('新权威表为 STRICT，约束四来源、五主体、四态、JSON、外键及不分叉同患者取代链', async () => {
  const { database } = await setup()
  expect(getTableOwner('clinical_reported_fact')).toBe('clinical-evidence')
  expect(NON_AUTHORITATIVE_STATE_TABLES.has('clinical_reported_fact')).toBe(false)
  for (const table of ['clinical_reported_fact', 'clinical_fact_verification']) {
    expect(database.driver.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(table)).toEqual({ strict: 1 })
  }
  for (const invalid of [
    { source_system_id: 'untrusted' }, { subject_kind: 'unknown' }, { presence: 'negative' },
    { category: 'free-text' }, { subject_id: 'another-patient' }, { registered_by_actor_id: 'missing' }, { epoch: 'missing' },
    { source_system_id: 'clinmesh-external-manual-entry' }, { value_json: '[]' }, { value_json: '{broken' },
    { value_json: '{"rawText":"x"}' }, { presence: 'unknown' }, { effective_at: 'not-a-date' },
    { supersedes_reported_fact_id: 'fact-1' }, { supersedes_reported_fact_id: 'missing' },
  ]) expect(() => insert(database, invalid)).toThrow()
  insert(database)
  expect(() => insert(database)).toThrow(/UNIQUE/)
  insert(database, { reported_fact_id: 'fact-2', source_version: '2', supersedes_reported_fact_id: 'fact-1' })
  expect(() => insert(database, { reported_fact_id: 'fork', source_version: '3', supersedes_reported_fact_id: 'fact-1' })).toThrow(/UNIQUE/)
  expect(() => insert(database, { reported_fact_id: 'cross-patient', patient_id: 'p2', subject_id: 'p2', source_version: '3', supersedes_reported_fact_id: 'fact-2' })).toThrow(/FOREIGN KEY/)
  const sources = ['clinmesh-previsit-intake', 'clinmesh-ambient-scribe', 'clinmesh-followup-reply', 'clinmesh-external-manual-entry']
  for (const [index, source] of sources.entries()) {
    insert(database, { reported_fact_id: `source-${index}`, source_reference: `Synthetic/${index}`, source_system_id: source,
      presence: 'unknown', value_json: '{"rawText":"记不清","normalizedValue":null}', institution_scope: source === 'clinmesh-external-manual-entry' ? 'external' : 'local' })
  }
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  expect(database.diagnostics().integrity).toBe('ok')
})

it('旧核验逐列与索引保留；升级、新建库与备份恢复保留相同事实状态哈希', async () => {
  const { database, directory } = await setup(true)
  const legacyInsert = `INSERT INTO clinical_fact_verification VALUES ('w', 'e', 'verification-legacy', 'outpatient', 'case-legacy', 'patient-1', 'fact-old', '2160-0', 'Observation/old', '1', 'verified', '旧核验', 'doctor', 'practitioner', 'role', '2026-08-24T00:00:00.000Z')`
  database.driver.exec(legacyInsert)
  const rows = database.driver.prepare('SELECT * FROM clinical_fact_verification').all()
  const indexSql = "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'clinical_fact_verification' ORDER BY name"
  const indexes = database.driver.prepare(indexSql).all()
  expect(applyMigrations(database).applied).toEqual([migration, '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
  expect(database.driver.prepare('SELECT * FROM clinical_fact_verification').all()).toEqual(rows)
  expect(database.driver.prepare(indexSql).all()).toEqual(indexes)
  const { database: fresh } = await setup()
  fresh.driver.exec(legacyInsert)
  seedPatientChannelPrincipals(fresh)
  expect(canonicalStateHash(fresh)).toBe(canonicalStateHash(database))
  for (const kind of ['patient', 'care-plan', 'diagnostic-closure']) {
    database.driver.prepare(`INSERT INTO clinical_fact_verification SELECT workspace_id, epoch, ?, ?, subject_id, patient_id, fact_id, item_code, source_reference, source_version, decision, note, actor_id, practitioner_id, practitioner_role_id, verified_at FROM clinical_fact_verification WHERE verification_id = 'verification-legacy'`).run(`v-${kind}`, kind)
  }
  const before = canonicalStateHash(database)
  insert(database)
  expect(canonicalStateHash(database)).not.toBe(before)
  const backupPath = join(directory, 'backup.sqlite')
  const backup = await backupDatabase(database, backupPath)
  const restored = await restoreDatabase({ authorityDatabasePath: database.databasePath, backupPath,
    destinationPath: join(directory, 'restored.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
  expect(restored.canonicalStateHash).toBe(backup.canonicalStateHash)
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  expect(database.diagnostics().integrity).toBe('ok')
})
