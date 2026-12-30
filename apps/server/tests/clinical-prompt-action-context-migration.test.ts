import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion,
  openClinMeshDatabase, restoreDatabase, type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'

const migration = '0156_clinical-prompt-action-context.sql'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function setup(legacy = false) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prompt-context-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const database = openClinMeshDatabase({ databasePath: join(directory, 'hospital.sqlite'), busyTimeoutMs: 5000 })
  cleanups.push(async () => database.close())
  const source = resolve(import.meta.dirname, '../drizzle')
  if (legacy) {
    const prior = join(directory, 'migrations')
    await mkdir(prior)
    for (const file of await readdir(source)) {
      if (file < migration && file.endsWith('.sql')) await copyFile(join(source, file), join(prior, file))
    }
    applyMigrations(database, prior)
  } else applyMigrations(database)
  return { database, directory }
}

function insert(database: ClinMeshDatabase, timing: string, cardId = timing) {
  database.driver.prepare(`INSERT INTO clinical_prompt_card_snapshot VALUES
    ('w','e','inpatient','admission','admission',?,?,NULL,NULL,NULL,'display','[]','{}','2026-12-10','2026-12-10')`)
    .run(cardId, timing)
  database.driver.prepare(`INSERT INTO clinical_prompt_safety_block_audit VALUES
    ('w','e',?,'inpatient','admission','2026-12-10',?,NULL,'forbidden-action','合成安全拦截','{}','doctor')`)
    .run(cardId, timing)
}

function assertIntegrity(database: ClinMeshDatabase) {
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  expect(database.diagnostics().integrity).toBe('ok')
  expect(database.driver.prepare(`SELECT name FROM pragma_table_list WHERE name IN
    ('clinical_prompt_card_snapshot','clinical_prompt_safety_block_audit') AND strict=1 ORDER BY name`).all()).toHaveLength(2)
}

describe('提示动作上下文存储升级', () => {
  it('新库支持动作上下文且保持时点与 JSON 约束', async () => {
    const { database } = await setup()
    insert(database, 'action')
    expect(() => insert(database, 'arbitrary')).toThrow(/CHECK constraint/)
    expect(() => database.driver.prepare("UPDATE clinical_prompt_card_snapshot SET card_json = 'invalid'").run()).toThrow(/CHECK constraint/)
    assertIntegrity(database)
  })

  it('旧提示、忽略和审计逐字保留，升级及备份恢复保持状态哈希与索引', async () => {
    const { database, directory } = await setup(true)
    insert(database, 'pci-plan')
    database.driver.prepare(`INSERT INTO clinical_prompt_card_dismissal VALUES
      ('w','e','inpatient','admission','pci-plan',NULL,'clinical-judgement','合成历史理由','doctor','2026-12-10','original-audit')`).run()
    const tables = ['clinical_prompt_card_snapshot', 'clinical_prompt_card_dismissal', 'clinical_prompt_safety_block_audit']
    const rows = tables.map(table => database.driver.prepare(`SELECT * FROM ${table}`).all())
    const indexes = database.driver.prepare("SELECT name, sql FROM sqlite_schema WHERE type='index' AND name LIKE 'clinical_prompt_%' ORDER BY name").all()
    const hash = canonicalStateHash(database)
    const throughTarget = join(directory, 'migrations')
    await copyFile(resolve(import.meta.dirname, '../drizzle', migration), join(throughTarget, migration))
    expect(applyMigrations(database, throughTarget).applied).toEqual([migration])
    expect(canonicalStateHash(database)).toBe(hash)
    expect(tables.map(table => database.driver.prepare(`SELECT * FROM ${table}`).all())).toEqual(rows)
    expect(database.driver.prepare("SELECT name, sql FROM sqlite_schema WHERE type='index' AND name LIKE 'clinical_prompt_%' ORDER BY name").all()).toEqual(indexes)
    insert(database, 'action')
    assertIntegrity(database)
    expect(applyMigrations(database).applied).toEqual(['0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    const backupPath = join(directory, 'backup.sqlite')
    const backup = await backupDatabase(database, backupPath)
    const destinationPath = join(directory, 'restored.sqlite')
    const restored = await restoreDatabase({ authorityDatabasePath: database.databasePath, backupPath, destinationPath, busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
    expect(restored.canonicalStateHash).toBe(backup.canonicalStateHash)
    const restoredDb = openClinMeshDatabase({ databasePath: destinationPath, busyTimeoutMs: 5000 })
    cleanups.push(async () => restoredDb.close())
    expect(tables.map(table => restoredDb.driver.prepare(`SELECT * FROM ${table}`).all()))
      .toEqual(tables.map(table => database.driver.prepare(`SELECT * FROM ${table}`).all()))
    assertIntegrity(restoredDb)
    expect(applyMigrations(restoredDb).applied).toEqual([])
  })
})
