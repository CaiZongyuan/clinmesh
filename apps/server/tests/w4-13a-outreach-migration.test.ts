import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  NON_AUTHORITATIVE_STATE_TABLES,
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { getTableOwnership, verifyTableOwnershipCoverage } from '../src/kernel/table-ownership.ts'
import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'

it('0182 建立 care_outreach_attempt STRICT 权威表并守卫归属、表级约束与新建/升级/恢复三路径哈希一致', async () => {
  expect(getTableOwnership('care_outreach_attempt')).toEqual({ owner: 'longitudinal-care' })
  expect(NON_AUTHORITATIVE_STATE_TABLES.has('care_outreach_attempt')).toBe(false)
  expect(verifyTableOwnershipCoverage().ok).toBe(true)

  const root = mkdtempSync(join(tmpdir(), 'clinmesh-0182-'))
  const open = (name: string) => openClinMeshDatabase({ databasePath: join(root, name), busyTimeoutMs: 5000 })
  const fresh = open('new.sqlite')
  const legacy = open('legacy.sqlite')
  try {
    const source = new URL('../drizzle', import.meta.url).pathname
    for (const file of readdirSync(source).filter(file => file.endsWith('.sql') && file < '0182')) {
      copyFileSync(join(source, file), join(root, file))
    }
    applyMigrations(legacy, root)
    applyMigrations(fresh)

    const tableSql = fresh.driver.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'care_outreach_attempt'",
    ).get() as { sql: string } | undefined
    expect(tableSql?.sql).toContain('STRICT')

    for (const database of [fresh, legacy]) {
      database.driver.exec(`
        UPDATE registration_number_authority SET authority_id='00000000-0000-4000-8000-000000000959' WHERE singleton=1;
        INSERT INTO workspace(workspace_id,name,active_epoch,policy_version,created_at) VALUES ('w','合成','e',1,'2026-01-01T00:00:00.000Z');
        INSERT INTO workspace_epoch(workspace_id,epoch,state,scenario_id,created_at) VALUES ('w','e','active','s','2026-01-01T00:00:00.000Z');
        INSERT INTO practitioner_role_binding VALUES ('w','role-nurse','prac-nurse','followup-nurse','org-1','loc-1',1);
        INSERT INTO fhir_resource(workspace_id,epoch,resource_type,resource_id,version_id,last_updated,owner_kind,deleted,content_json,content_hash,source_module)
          VALUES ('w','e','Patient','pat-1',1,'2026-01-01T00:00:00.000Z','identity',0,'{"resourceType":"Patient","id":"pat-1","active":true}','0000000000000000000000000000000000000000000000000000000000000000','identity');
        INSERT INTO care_work_item(
          workspace_id, epoch, work_item_id, patient_id, organization_id,
          stable_key, kind, tier, status, due_at, followup_card_json, created_at, updated_at
        ) VALUES ('w','e','wi-1','pat-1','org-1','plan:p1:v1:tp:t-plus-7','symptom-check','routine','pending-contact',
          '2026-01-08T01:00:00.000Z','{"protocolId":"p","timepointId":"t-plus-7"}','2026-01-08T01:00:00.000Z','2026-01-08T01:00:00.000Z');
      `)
      seedPatientChannelPrincipals(database)
    }

    expect(applyMigrations(legacy).applied).toEqual(['0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    expect(applyMigrations(legacy).applied).toEqual([])

    const seedAttempt = (database: ReturnType<typeof open>) => {
      database.driver.prepare(`
        INSERT INTO care_outreach_attempt(
          workspace_id, epoch, attempt_id, patient_id, work_item_id,
          outreach_kind, channel, trigger_source, status,
          generated_at, sent_at, delivered_at,
          delivery_basis, delivery_receipt_ref, delivered_by_role_id,
          recorded_by_role_id, recorded_by_actor_id, call_connected, call_summary,
          created_at, updated_at
        ) VALUES (
          'w','e','att-1','pat-1','wi-1',
          'phone-call','manual-phone','manual-contact','delivered',
          '2026-01-08T02:00:00.000Z','2026-01-08T02:00:00.000Z','2026-01-08T02:00:00.000Z',
          '电话核实本人并发送随访入口','ContactRecord/att-1','role-nurse',
          'role-nurse','actor-nurse',1,'已告知第 7 天随访',
          '2026-01-08T02:00:00.000Z','2026-01-08T02:00:00.000Z'
        )
      `).run()
    }
    seedAttempt(fresh)
    seedAttempt(legacy)

    // 反例 1：work_item_id 与 closure_id 不可同时为空
    expect(() => fresh.driver.prepare(`
      INSERT INTO care_outreach_attempt(
        workspace_id, epoch, attempt_id, patient_id,
        outreach_kind, channel, trigger_source, status,
        generated_at, recorded_by_actor_id, created_at, updated_at
      ) VALUES (
        'w','e','att-bad-target','pat-1',
        'message','patient-inbox','scheduler','generated',
        '2026-01-08T02:00:00.000Z','system:followup','2026-01-08T02:00:00.000Z','2026-01-08T02:00:00.000Z'
      )
    `).run()).toThrow(/CHECK constraint failed/)

    // 反例 2：status='delivered' 必须具备 delivered_at、delivery_basis 与登记人或回执
    expect(() => fresh.driver.prepare(`
      INSERT INTO care_outreach_attempt(
        workspace_id, epoch, attempt_id, patient_id, work_item_id,
        outreach_kind, channel, trigger_source, status,
        generated_at, recorded_by_actor_id, created_at, updated_at
      ) VALUES (
        'w','e','att-bad-deliver','pat-1','wi-1',
        'message','manual-in-person','manual-contact','delivered',
        '2026-01-08T02:00:00.000Z','actor-nurse','2026-01-08T02:00:00.000Z','2026-01-08T02:00:00.000Z'
      )
    `).run()).toThrow(/CHECK constraint failed/)

    // 反例 3：status='cancelled' 必须同时具备 cancelled_at 与非空 cancellation_reason
    expect(() => fresh.driver.prepare(`
      INSERT INTO care_outreach_attempt(
        workspace_id, epoch, attempt_id, patient_id, work_item_id,
        outreach_kind, channel, trigger_source, status,
        generated_at, recorded_by_actor_id, created_at, updated_at
      ) VALUES (
        'w','e','att-bad-cancel','pat-1','wi-1',
        'message','patient-inbox','patient-plan-withdraw','cancelled',
        '2026-01-08T02:00:00.000Z','system:patient-channel','2026-01-08T02:00:00.000Z','2026-01-08T02:00:00.000Z'
      )
    `).run()).toThrow(/CHECK constraint failed/)

    // 反例 4：phone-call 必须记录 call_connected
    expect(() => fresh.driver.prepare(`
      INSERT INTO care_outreach_attempt(
        workspace_id, epoch, attempt_id, patient_id, work_item_id,
        outreach_kind, channel, trigger_source, status,
        generated_at, recorded_by_actor_id, created_at, updated_at
      ) VALUES (
        'w','e','att-bad-phone','pat-1','wi-1',
        'phone-call','manual-phone','manual-contact','unreachable',
        '2026-01-08T02:00:00.000Z','actor-nurse','2026-01-08T02:00:00.000Z','2026-01-08T02:00:00.000Z'
      )
    `).run()).toThrow(/CHECK constraint failed/)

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
