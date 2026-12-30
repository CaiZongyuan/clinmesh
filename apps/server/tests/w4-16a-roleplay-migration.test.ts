import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { provisionWorkspaceSystemActors } from '../src/modules/identity/index.ts'

it('0180 保留问诊轮次和回复尝试，新建、升级和恢复三路径哈希一致', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-0180-'))
  const open = (name: string) => openClinMeshDatabase({ databasePath: join(root, name), busyTimeoutMs: 5000 })
  const fresh = open('new.sqlite')
  const legacy = open('legacy.sqlite')
  try {
    const source = fileURLToPath(new URL('../drizzle', import.meta.url))
    for (const file of readdirSync(source).filter(file => file.endsWith('.sql') && file < '0180')) {
      copyFileSync(join(source, file), join(root, file))
    }
    applyMigrations(legacy, root)
    applyMigrations(fresh)
    for (const database of [fresh, legacy]) {
  new WorkspaceRepository(database).install({ workspaceId: 'w', workspaceName: '合成问诊迁移', epoch: 'e', scenarioId: 's', scenarioRunId: 'r', createdAt: '2026-08-24T00:00:00.000Z' })
  database.driver.exec(`
    UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000780' WHERE singleton = 1;
    INSERT INTO scenario_epoch_state (workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed, virtual_time, clock_revision, initial_state_hash) VALUES ('w','e','r','s',1,'2026-08-24T00:00:00.000Z',1,'initial');
    INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES ('w','e','dept','department','D','合成科','Synthetic');
    INSERT INTO outpatient_case (workspace_id,epoch,case_id,scenario_run_id,patient_id,registration_id,encounter_id,account_id,department_id,location_id,initial_task_id,status,arrived_at,updated_at)
      VALUES ('w','e','case','r','patient','reg','encounter','account','dept','location','triage','first-visit','2026-08-24T00:00:00.000Z','2026-08-24T00:00:00.000Z');
    INSERT INTO consultation(workspace_id,epoch,case_id,version) VALUES ('w','e','case',7);
    INSERT INTO consultation_turn (workspace_id,epoch,turn_id,case_id,sequence,speaker,kind,source,message_text,actor_id,practitioner_id,persona_revision,report_reference,recorded_at) VALUES ('w','e','turn','case',6,'doctor','text','legacy-question-answer','哪里不舒服？',NULL,NULL,NULL,NULL,'2026-08-24');
    INSERT INTO consultation_reply_attempt VALUES ('w','e','attempt','encounter','turn','unknown','2026-08-24','2026-08-25',NULL);
    INSERT INTO consultation_reply_intent VALUES ('w','e','doctor','ask','key','attempt');
      `)
    }
    expect(applyMigrations(legacy).applied).toEqual(['0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    for (const database of [legacy, fresh]) {
      provisionWorkspaceSystemActors(database, { workspaceId: 'w' })
      expect(database.driver.prepare('SELECT mode, version FROM consultation').get()).toEqual({ mode: 'simulated-agent', version: 7 })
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
