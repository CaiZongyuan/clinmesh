import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'

it('0176 仅补齐未关闭闭环，保护放行历史，新建、升级和恢复三路径哈希一致', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-0176-'))
  const open = (name: string) => openClinMeshDatabase({ databasePath: join(root, name), busyTimeoutMs: 5000 })
  const fresh = open('new.sqlite')
  const legacy = open('legacy.sqlite')
  try {
    const source = new URL('../drizzle', import.meta.url).pathname
    for (const file of readdirSync(source).filter(file => file.endsWith('.sql') && file < '0176')) {
      copyFileSync(join(source, file), join(root, file))
    }
    applyMigrations(legacy, root)
    applyMigrations(fresh)
    for (const database of [fresh, legacy]) {
      database.driver.exec(`
        UPDATE registration_number_authority SET authority_id='00000000-0000-4000-8000-000000000939' WHERE singleton=1;
        INSERT INTO workspace(workspace_id,name,active_epoch,policy_version,created_at) VALUES ('w','合成','e',1,'2026-01-01');
        INSERT INTO workspace_epoch(workspace_id,epoch,state,scenario_id,created_at) VALUES ('w','e','active','s','2026-01-01');
        INSERT INTO practitioner_role_binding VALUES ('w','role','doctor','outpatient-doctor','org','loc',1);
        INSERT INTO diagnostic_closure(workspace_id,epoch,closure_id,task_id,patient_id,organization_id,owner_role_id,kind,status,created_at,updated_at)
          VALUES ('w','e','loop','loop','pat','org','role','external-order-tracking','pending-review','2026-01-01','2026-01-01'),
                 ('w','e','cancel','cancel','pat','org','role','external-order-tracking','cancelled','2026-01-01','2026-01-01');
      `)
      seedPatientChannelPrincipals(database)
    }
    expect(applyMigrations(legacy).applied).toEqual(['0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    expect(applyMigrations(legacy).applied).toEqual([])
    expect(legacy.driver.prepare('SELECT subject_id,status FROM clinical_changeset').all()).toEqual([{ subject_id: 'loop', status: 'open' }])
    fresh.driver.exec(`INSERT INTO clinical_changeset(workspace_id,epoch,changeset_id,patient_id,subject_kind,subject_id,status,opened_by_actor_id,created_at,updated_at)
      VALUES ('w','e','closure-loop','pat','diagnostic-closure','loop','open','system:followup','2026-01-01','2026-01-01')`)
    for (const database of [legacy, fresh]) {
      database.driver.exec(`UPDATE diagnostic_closure SET release_events_json='[{"kind":"release","releaseId":"synthetic"}]' WHERE closure_id='loop'`)
      expect(() => database.driver.exec(`UPDATE diagnostic_closure SET release_events_json='[]' WHERE closure_id='loop'`)).toThrow(/IMMUTABLE/)
      expect(database.driver.pragma('foreign_key_check')).toEqual([])
    }
    const hash = canonicalStateHash(fresh)
    expect(canonicalStateHash(legacy)).toBe(hash)
    const backupPath = join(root, 'backup.sqlite')
    expect((await backupDatabase(legacy, backupPath)).canonicalStateHash).toBe(hash)
    const restored = await restoreDatabase({ authorityDatabasePath: legacy.databasePath, backupPath,
      destinationPath: join(root, 'restore.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
    expect(restored.canonicalStateHash).toBe(hash)
  } finally {
    legacy.close()
    fresh.close()
    rmSync(root, { recursive: true, force: true })
  }
})
