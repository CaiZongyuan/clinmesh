import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { getTableOwnership, verifyTableOwnershipCoverage } from '../src/kernel/table-ownership.ts'
import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'

it('0181 建立 care_work_item STRICT 表并守卫归属、表级约束与新建/升级/恢复三路径哈希一致', async () => {
  expect(getTableOwnership('care_work_item')).toEqual({ owner: 'longitudinal-care' })
  expect(verifyTableOwnershipCoverage().ok).toBe(true)

  const root = mkdtempSync(join(tmpdir(), 'clinmesh-0181-'))
  const open = (name: string) => openClinMeshDatabase({ databasePath: join(root, name), busyTimeoutMs: 5000 })
  const fresh = open('new.sqlite')
  const legacy = open('legacy.sqlite')
  try {
    const source = new URL('../drizzle', import.meta.url).pathname
    for (const file of readdirSync(source).filter(file => file.endsWith('.sql') && file < '0181')) {
      copyFileSync(join(source, file), join(root, file))
    }
    applyMigrations(legacy, root)
    applyMigrations(fresh)

    const tableSql = fresh.driver.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'care_work_item'",
    ).get() as { sql: string } | undefined
    expect(tableSql?.sql).toContain('STRICT')

    for (const database of [fresh, legacy]) {
      database.driver.exec(`
        UPDATE registration_number_authority SET authority_id='00000000-0000-4000-8000-000000000946' WHERE singleton=1;
        INSERT INTO workspace(workspace_id,name,active_epoch,policy_version,created_at) VALUES ('w','合成','e',1,'2026-01-01T00:00:00.000Z');
        INSERT INTO workspace_epoch(workspace_id,epoch,state,scenario_id,created_at) VALUES ('w','e','active','s','2026-01-01T00:00:00.000Z');
        INSERT INTO practitioner_role_binding VALUES ('w','role-doc','prac-doc','outpatient-doctor','org-1','loc-1',1);
        INSERT INTO fhir_resource(workspace_id,epoch,resource_type,resource_id,version_id,last_updated,owner_kind,deleted,content_json,content_hash,source_module)
          VALUES ('w','e','Patient','pat-1',1,'2026-01-01T00:00:00.000Z','identity',0,'{"resourceType":"Patient","id":"pat-1","active":true}','0000000000000000000000000000000000000000000000000000000000000000','identity');
      `)
      seedPatientChannelPrincipals(database)
    }

    expect(applyMigrations(legacy).applied).toEqual(['0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    expect(applyMigrations(legacy).applied).toEqual([])

    const seedWorkItem = (database: ReturnType<typeof open>) => {
      database.driver.prepare(`
        INSERT INTO care_work_item(
          workspace_id, epoch, work_item_id, patient_id, organization_id,
          stable_key, kind, tier, status, due_at, followup_card_json, created_at, updated_at
        ) VALUES ('w','e','wi-1','pat-1','org-1','plan:p1:v1:tp:t-plus-7','symptom-check','routine','pending-contact',
          '2026-01-08T01:00:00.000Z','{"protocolId":"p","timepointId":"t-plus-7"}','2026-01-08T01:00:00.000Z','2026-01-08T01:00:00.000Z')
      `).run()
    }
    seedWorkItem(fresh)
    seedWorkItem(legacy)

    // 反例 1：面对面工作项禁止 auto-completed
    expect(() => fresh.driver.prepare(`
      INSERT INTO care_work_item(
        workspace_id, epoch, work_item_id, patient_id, organization_id,
        stable_key, kind, tier, status, due_at, followup_card_json, created_at, updated_at
      ) VALUES ('w','e','wi-inperson','pat-1','org-1','plan:p1:v1:tp:t-plus-30','in-person-followup','routine','auto-completed',
        '2026-01-31T01:00:00.000Z','{"protocolId":"p","timepointId":"t-plus-30"}','2026-01-31T01:00:00.000Z','2026-01-31T01:00:00.000Z')
    `).run()).toThrow(/CHECK constraint failed/)

    // 反例 2：未记录 delivered_at 时禁止写入 reply_deadline_at
    expect(() => fresh.driver.prepare(`
      INSERT INTO care_work_item(
        workspace_id, epoch, work_item_id, patient_id, organization_id,
        stable_key, kind, tier, status, due_at, reply_deadline_at, followup_card_json, created_at, updated_at
      ) VALUES ('w','e','wi-nodeliver','pat-1','org-1','plan:p1:v1:tp:t-plus-14','symptom-check','routine','pending-contact',
        '2026-01-15T01:00:00.000Z','2026-01-18T01:00:00.000Z','{"protocolId":"p","timepointId":"t-plus-14"}','2026-01-15T01:00:00.000Z','2026-01-15T01:00:00.000Z')
    `).run()).toThrow(/CHECK constraint failed/)

    // 反例 3：同患者同目标决定仅允许一条未结 cross-pack-conflict
    fresh.driver.prepare(`
      INSERT INTO care_work_item(
        workspace_id, epoch, work_item_id, patient_id, organization_id, target_decision_key,
        stable_key, kind, tier, status, due_at, followup_card_json, created_at, updated_at
      ) VALUES ('w','e','wi-conf-1','pat-1','org-1','goal:ldl-c','conflict:pat-1:goal:ldl-c:1','cross-pack-conflict','conflict-and-recall','pending-escalation',
        '2026-01-09T01:00:00.000Z','{"protocolId":"p","timepointId":"conflict"}','2026-01-09T01:00:00.000Z','2026-01-09T01:00:00.000Z')
    `).run()
    expect(() => fresh.driver.prepare(`
      INSERT INTO care_work_item(
        workspace_id, epoch, work_item_id, patient_id, organization_id, target_decision_key,
        stable_key, kind, tier, status, due_at, followup_card_json, created_at, updated_at
      ) VALUES ('w','e','wi-conf-2','pat-1','org-1','goal:ldl-c','conflict:pat-1:goal:ldl-c:2','cross-pack-conflict','conflict-and-recall','in-progress',
        '2026-01-09T02:00:00.000Z','{"protocolId":"p","timepointId":"conflict"}','2026-01-09T02:00:00.000Z','2026-01-09T02:00:00.000Z')
    `).run()).toThrow(/UNIQUE constraint failed/)
    fresh.driver.prepare("DELETE FROM care_work_item WHERE work_item_id = 'wi-conf-1'").run()

    for (const database of [fresh, legacy]) {
      expect(database.driver.pragma('foreign_key_check')).toEqual([])
    }

    const hash = canonicalStateHash(fresh)
    expect(canonicalStateHash(legacy)).toBe(hash)
    const backupPath = join(root, 'backup.sqlite')
    expect((await backupDatabase(legacy, backupPath)).canonicalStateHash).toBe(hash)
    const restored = await restoreDatabase({
      authorityDatabasePath: legacy.databasePath,
      backupPath,
      destinationPath: join(root, 'restore.sqlite'),
      busyTimeoutMs: 5000,
      expectedSchemaVersion: expectedSchemaVersion(),
    })
    expect(restored.canonicalStateHash).toBe(hash)
  } finally {
    legacy.close()
    fresh.close()
    rmSync(root, { recursive: true, force: true })
  }
})
