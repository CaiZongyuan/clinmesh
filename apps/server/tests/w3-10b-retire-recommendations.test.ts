import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'

const migration = '0158_drop-doctor-recommendations.sql'
const retired = ['doctor_recommendation_execution_continue', 'doctor_recommendation_execution_unit', 'doctor_recommendation_execution_plan', 'doctor_recommendation_execution', 'doctor_recommendation_state']

it('退役推荐表后，新建库、含存量执行链的旧库升级与备份恢复具有相同业务状态哈希', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-10b-'))
  const opened: ReturnType<typeof openClinMeshDatabase>[] = []
  const open = (name: string) => { const db = openClinMeshDatabase({ databasePath: join(dir, name), busyTimeoutMs: 5000 }); opened.push(db); return db }
  const tables = (db: ReturnType<typeof open>) => db.driver.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${retired.map(() => '?').join(',')}) ORDER BY name`).all(...retired)
  const seed = (db: ReturnType<typeof open>) => db.driver.exec(`
    UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000154' WHERE singleton = 1;
    INSERT INTO workspace (workspace_id, name, active_epoch, created_at) VALUES ('ws', '合成迁移医院', 'epoch', '2026-12-10T00:00:00Z');
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at) VALUES ('ws', 'epoch', 'active', 'scenario', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
    INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at) VALUES ('ws', 'epoch', 'run', 'scenario', 'active', '2026-12-10T00:00:00Z');
    INSERT INTO scenario_definition (scenario_id, version, kind, schema_version) VALUES ('scenario', '1.0.0', 'candidate', '1');
    INSERT INTO scenario_epoch_state (workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed, virtual_time, initial_state_hash) VALUES ('ws', 'epoch', 'run', 'scenario', 777, '2026-12-10T00:00:00Z', 'initial');
    INSERT INTO outpatient_catalog (workspace_id, epoch, item_id, kind, code, name_zh, name_en) VALUES ('ws', 'epoch', 'dept', 'department', 'TEST', '测试科', 'Test');
    INSERT INTO outpatient_case (workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id, encounter_id, account_id, department_id, location_id, initial_task_id, status, arrived_at, updated_at)
    VALUES ('ws', 'epoch', 'case', 'run', 'patient', 'reg', 'enc', 'acct', 'dept', 'loc', 'task', 'first-visit', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
  `)
  try {
    const preDir = join(dir, 'pre-migrations')
    await mkdir(preDir)
    const source = fileURLToPath(new URL('../drizzle/', import.meta.url))
    const files = (await readdir(source)).filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < migration)
    await Promise.all(files.map(file => copyFile(join(source, file), join(preDir, file))))
    const fresh = open('fresh.sqlite')
    expect(applyMigrations(fresh).applied).toContain(migration)
    seed(fresh)
    seedPatientChannelPrincipals(fresh)
    expect(tables(fresh)).toEqual([])
    const hash = canonicalStateHash(fresh)
    const legacy = open('legacy.sqlite')
    applyMigrations(legacy, preDir)
    seed(legacy)
    expect(tables(legacy)).toHaveLength(5)
    legacy.driver.exec(`
      INSERT INTO doctor_recommendation_state VALUES ('ws', 'epoch', 'actor', 'context', 'case', 'laboratory', 1, 'fingerprint', '{}', '{}', '{}', 'ready', '2026-12-10T00:00:00Z');
      INSERT INTO doctor_recommendation_execution VALUES ('ws', 'epoch', 'execution', '{}', 0);
      INSERT INTO doctor_recommendation_execution_plan VALUES ('ws', 'epoch', 'execution', 'generation', '{}');
      INSERT INTO doctor_recommendation_execution_unit (workspace_id, epoch, execution_key, stage, batch_id, input_hash, dependencies_json, status, request_count, result_json)
      VALUES ('ws', 'epoch', 'execution', 'generation', 'batch', 'hash', '[]', 'succeeded', 1, '{}');
      INSERT INTO doctor_recommendation_execution_continue VALUES ('ws', 'epoch', 'execution', 'intent');
    `)
    expect(legacy.driver.pragma('foreign_key_check')).toEqual([])
    const legacyHash = canonicalStateHash(legacy)
    const retirementSql = await readFile(join(source, migration), 'utf8')
    await writeFile(join(preDir, migration), `${retirementSql}\nSELECT * FROM missing_retirement_table;\n`)
    expect(() => applyMigrations(legacy, preDir)).toThrow('missing_retirement_table')
    expect(tables(legacy)).toHaveLength(5)
    expect(canonicalStateHash(legacy)).toBe(legacyHash)
    expect(legacy.diagnostics().foreignKeys).toBe(true)
    expect(legacy.driver.pragma('foreign_key_check')).toEqual([])
    expect(applyMigrations(legacy)).toEqual({ applied: [migration, '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'], schemaVersion: expectedSchemaVersion() })
    expect(tables(legacy)).toEqual([])
    expect(legacy.driver.pragma('foreign_key_check')).toEqual([])
    expect(canonicalStateHash(legacy)).toBe(hash)
    expect(applyMigrations(legacy).applied).toEqual([])
    expect(canonicalStateHash(legacy)).toBe(hash)
    const backupPath = join(dir, 'backup.sqlite'), destinationPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacy, backupPath)).toMatchObject({ integrity: 'ok', canonicalStateHash: hash })
    expect(await restoreDatabase({ authorityDatabasePath: join(dir, 'legacy.sqlite'), backupPath, destinationPath, busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })).toMatchObject({ integrity: 'ok', canonicalStateHash: hash })
    const restored = open('restored.sqlite')
    expect(tables(restored)).toEqual([])
    expect(canonicalStateHash(restored)).toBe(hash)
  } finally {
    for (const db of opened.reverse()) if (db.driver.open) db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
