import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion,
  openClinMeshDatabase, restoreDatabase, type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'

const migration = '0154_bedside-questionnaire-subject-kinds.sql'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function setup(legacy = false) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-bedside-unknown-'))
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
  return { database, directory }
}

function insert(database: ClinMeshDatabase, kind: string, revision = 1, json = '[]') {
  return database.driver.prepare('INSERT INTO bedside_questionnaire_answers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('w', 'e', kind, `subject-${kind}`, 'p', revision, json, 'doctor', '2026-12-10T00:00:00.000Z')
}

function assertConstraints(database: ClinMeshDatabase) {
  expect(database.driver.prepare("SELECT strict FROM pragma_table_list WHERE name = 'bedside_questionnaire_answers'").get()).toEqual({ strict: 1 })
  for (const kind of ['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure']) insert(database, kind)
  expect(() => insert(database, 'illegal')).toThrow(/CHECK constraint/)
  expect(() => insert(database, 'patient', 0)).toThrow(/CHECK constraint/)
  expect(() => insert(database, 'patient', 2, '{broken')).toThrow(/CHECK constraint/)
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  expect(database.diagnostics().integrity).toBe('ok')
}

describe('床旁问卷五主体重建', () => {
  it('新建库使用 STRICT 五主体约束且拒绝坏修订与 JSON', async () => {
    const { database } = await setup()
    assertConstraints(database)
  })

  it('旧答案逐列和索引保留，升级与备份恢复维持状态哈希', async () => {
    const { database, directory } = await setup(true)
    insert(database, 'outpatient', 7, '[{"code":"smoking-status","textValue":"never"}]')
    const beforeRows = database.driver.prepare('SELECT * FROM bedside_questionnaire_answers').all()
    const indexes = database.driver.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'bedside_questionnaire_answers' ORDER BY name").all()
    const beforeHash = canonicalStateHash(database)
    const throughTarget = join(directory, 'migrations')
    await copyFile(resolve(import.meta.dirname, '../drizzle', migration), join(throughTarget, migration))
    expect(applyMigrations(database, throughTarget).applied).toEqual([migration])
    expect(database.driver.prepare('SELECT * FROM bedside_questionnaire_answers').all()).toEqual(beforeRows)
    expect(database.driver.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'bedside_questionnaire_answers' ORDER BY name").all()).toEqual(indexes)
    expect(canonicalStateHash(database)).toBe(beforeHash)
    assertConstraints(database)
    expect(applyMigrations(database).applied).toEqual(['0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    const backupPath = join(directory, 'backup.sqlite')
    const backedUp = await backupDatabase(database, backupPath)
    const destinationPath = join(directory, 'restored.sqlite')
    const restored = await restoreDatabase({ authorityDatabasePath: database.databasePath, backupPath, destinationPath, busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
    expect(restored.canonicalStateHash).toBe(backedUp.canonicalStateHash)
    const restoredDb = openClinMeshDatabase({ databasePath: destinationPath, busyTimeoutMs: 5000 })
    cleanups.push(async () => restoredDb.close())
    expect(restoredDb.driver.prepare('SELECT * FROM bedside_questionnaire_answers ORDER BY subject_kind, revision').all())
      .toEqual(database.driver.prepare('SELECT * FROM bedside_questionnaire_answers ORDER BY subject_kind, revision').all())
    expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(applyMigrations(restoredDb).applied).toEqual([])
  })
})
