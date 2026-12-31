import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { PharmacyRepository } from '../src/modules/pharmacy/infra/pharmacy-repository.ts'
import { OutpatientCaseRepository } from '../src/modules/outpatient/infra/outpatient-case-repository.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'

const migration = '0161_downstream-return.sql'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
async function setup(legacy = false) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-downstream-migration-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const database = openClinMeshDatabase({ databasePath: join(directory, 'hospital.sqlite'), busyTimeoutMs: 5000 })
  cleanups.push(async () => database.close())
  if (legacy) {
    const prior = join(directory, 'migrations'), source = resolve(import.meta.dirname, '../drizzle')
    await mkdir(prior)
    for (const file of await readdir(source)) if (file < migration && file.endsWith('.sql')) await copyFile(join(source, file), join(prior, file))
    applyMigrations(database, prior)
  } else applyMigrations(database)
  new WorkspaceRepository(database).install({ workspaceId: 'w', workspaceName: '合成退回迁移', epoch: 'e', scenarioId: 's', scenarioRunId: 'r', createdAt: '2026-08-24T00:00:00.000Z' })
  database.driver.exec(`
    UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000780' WHERE singleton = 1;
    INSERT INTO scenario_epoch_state (workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed, virtual_time, clock_revision, initial_state_hash) VALUES ('w','e','r','s',1,'2026-08-24T00:00:00.000Z',1,'initial');
    INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES ('w','e','dept','department','D','合成科','Synthetic');
    INSERT INTO outpatient_case (workspace_id,epoch,case_id,scenario_run_id,patient_id,registration_id,encounter_id,account_id,department_id,location_id,initial_task_id,status,arrived_at,updated_at)
      VALUES ('w','e','case','r','patient','reg','encounter','account','dept','location','triage','first-visit','2026-08-24T00:00:00.000Z','2026-08-24T00:00:00.000Z');
    INSERT INTO prescription (workspace_id,epoch,prescription_id,case_id,prescription_number,status,version,authored_by,authored_at,signed_at${legacy ? '' : ',prescription_category,batch_id,batch_sequence,batch_total'})
      VALUES ('w','e','rx','case','RX-1','paid',2,'doctor','2026-08-24T00:00:00.000Z','2026-08-24T00:00:00.000Z'${legacy ? '' : ",'western-or-patent','rx',1,1"});
    INSERT INTO prescription_review VALUES ('w','e','review','rx','approved','原审核','pharmacist','2026-08-24T00:00:00.000Z');
    INSERT INTO inpatient_ward VALUES ('w','e','ward','org','合成病区');
    INSERT INTO inpatient_admission (workspace_id,epoch,admission_id,patient_id,inpatient_number,admission_route,ward_id,organization_id,status,registered_at)
      VALUES ('w','e','admission','patient','IP-1','direct','ward','org','admitted','2026-08-24T00:00:00.000Z');
    INSERT INTO inpatient_order VALUES ('w','e','order','admission','medication','temporary','med',1,'合成药','1片',1,'片','ONCE','PO',100,'verified',2,'org','2026-08-24T00:00:00.000Z','doctor','2026-08-24T00:00:00.000Z',NULL,NULL);
    INSERT INTO inpatient_execution VALUES ('w','e','execution','order','2026-08-24T00:00:00.000Z','pending',1,NULL,NULL);
    INSERT INTO inpatient_order_verification (workspace_id,epoch,order_id,kind,order_version,actor_id,practitioner_role_id,virtual_time)
      VALUES ('w','e','order','verify',1,'nurse','nurse-role','2026-08-24T00:00:00.000Z');
  `)
  return { database, directory }
}

it('四表完整重建保留既有记录与执行外键；新建、升级、备份恢复三路径状态哈希一致', async () => {
  const { database, directory } = await setup(true)
  const tables = ['prescription', 'prescription_review', 'inpatient_order', 'inpatient_execution']
  const before = tables.map(table => database.driver.prepare(`SELECT * FROM ${table}`).all())
  expect(applyMigrations(database)).toEqual({ applied: [migration, '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'], schemaVersion: expectedSchemaVersion() })
  expect(tables.map((table, index) => (
    index === 0
      ? (before[0] as Array<Record<string, unknown>>).map(row => ({
          ...row,
          prescription_category: 'western-or-patent',
          batch_id: row.prescription_id,
          batch_sequence: 1,
          batch_total: 1,
        }))
      : before[index]
  ))).toEqual(tables.map(table => database.driver.prepare(`SELECT * FROM ${table}`).all()))
  const { database: fresh } = await setup()
  seedPatientChannelPrincipals(fresh)
  expect(canonicalStateHash(database)).toBe(canonicalStateHash(fresh))
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  for (const table of [...tables, 'inpatient_order_verification']) expect(database.driver.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(table)).toEqual({ strict: 1 })
  const backupPath = join(directory, 'backup.sqlite'), backup = await backupDatabase(database, backupPath)
  const restored = await restoreDatabase({ authorityDatabasePath: database.databasePath, backupPath, destinationPath: join(directory, 'restored.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
  expect(restored.canonicalStateHash).toBe(backup.canonicalStateHash)
  const restoredDb = openClinMeshDatabase({ databasePath: join(directory, 'restored.sqlite'), busyTimeoutMs: 5000 })
  try { expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([]) } finally { restoredDb.close() }
})

it('旧库撤回处方释放当前病例绑定，保留撤回与草稿后可重新签发绑定且不影响有效处方', async () => {
  const { database } = await setup(true)
  const scope = { workspaceId: 'w', epoch: 'e' }, now = '2026-08-24T00:00:00.000Z'
  database.driver.exec(`
    INSERT INTO workspace_actor VALUES ('w','doctor','human','active','${now}');
    INSERT INTO practitioner_role_binding (workspace_id,practitioner_role_id,practitioner_id,role_code,organization_id,location_id,active)
      VALUES ('w','doctor-role','practitioner','outpatient-doctor','dept','location',1);
    UPDATE outpatient_case SET prescription_id = 'rx' WHERE case_id = 'case';
    INSERT INTO prescription_withdrawal VALUES ('w','e','withdrawal','rx',1,'doctor','doctor-role','${now}');
    INSERT INTO prescription_draft_state VALUES ('w','e','case',3,'{"items":[{"catalogItemId":"med","doseText":"1片","frequencyCode":"QD","routeCode":"PO","quantity":5,"courseDays":5}]}','doctor','${now}');
    INSERT INTO outpatient_case (workspace_id,epoch,case_id,scenario_run_id,patient_id,registration_id,encounter_id,account_id,department_id,location_id,initial_task_id,status,arrived_at,updated_at,prescription_id)
      VALUES ('w','e','active-case','r','patient-2','reg-2','encounter-2','account-2','dept','location','triage-2','first-visit','${now}','${now}','active-rx');
    INSERT INTO prescription VALUES ('w','e','active-rx','active-case','RX-ACTIVE','signed',1,'doctor','${now}','${now}');
  `)
  const history = database.driver.prepare('SELECT * FROM prescription_withdrawal').all()
  const pharmacy = new PharmacyRepository(database), cases = new OutpatientCaseRepository(database)
  const draft = pharmacy.findPrescriptionDraftState(scope, 'case')
  expect(draft).toMatchObject({ version: 3, draft_json: expect.any(String) })
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  expect(applyMigrations(database)).toEqual({ applied: [migration, '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'], schemaVersion: expectedSchemaVersion() })
  expect(database.driver.prepare("SELECT status FROM prescription WHERE prescription_id = 'rx'").get()).toEqual({ status: 'withdrawn' })
  expect(database.driver.prepare("SELECT prescription_id FROM outpatient_case WHERE case_id = 'case'").get()).toEqual({ prescription_id: null })
  expect(database.driver.prepare("SELECT prescription_id FROM outpatient_case WHERE case_id = 'active-case'").get()).toEqual({ prescription_id: 'active-rx' })
  expect(database.driver.prepare('SELECT * FROM prescription_withdrawal').all()).toEqual(history)
  expect(pharmacy.findPrescriptionDraftState(scope, 'case')).toEqual(draft)
  database.driver.transaction(() => {
    pharmacy.insertPrescription(scope, { prescriptionId: 'new-rx', caseId: 'case', prescriptionNumber: 'RX-NEW', authoredBy: 'doctor', authoredByPractitionerRoleId: 'doctor-role', authoredAt: now })
    expect(cases.bindPrescriptionIfUnset(scope, 'case', 'new-rx', now)).toBe(true)
  })()
  expect(database.driver.prepare("SELECT prescription_id FROM outpatient_case WHERE case_id = 'case'").get()).toEqual({ prescription_id: 'new-rx' })
  expect(database.driver.prepare("SELECT prescription_id,status FROM prescription WHERE case_id = 'case' ORDER BY prescription_id").all()).toEqual([
    { prescription_id: 'new-rx', status: 'signed' }, { prescription_id: 'rx', status: 'withdrawn' },
  ])
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
})

it('多张处方迁移放开同病例多张有效处方约束，退回理由仍必填且住院医嘱和校对记录支持退回', async () => {
  const { database } = await setup()
  database.driver.exec(`INSERT INTO prescription (workspace_id,epoch,prescription_id,case_id,prescription_number,status,version,authored_by,authored_at,signed_at,prescription_category,batch_id,batch_sequence,batch_total)
    SELECT workspace_id,epoch,'rx-2',case_id,'RX-2','signed',1,authored_by,authored_at,signed_at,'western-or-patent','rx-2',1,1 FROM prescription WHERE prescription_id='rx'`)
  database.driver.exec("UPDATE prescription SET status='returned' WHERE prescription_id='rx'")
  expect(() => database.driver.exec("UPDATE prescription_review SET status='returned',note=' ' WHERE review_id='review'")).toThrow(/CHECK/)
  database.driver.exec("UPDATE prescription_review SET status='returned',note='需核实' WHERE review_id='review'; UPDATE inpatient_order SET state='returned' WHERE order_id='order'")
  expect(() => database.driver.exec("INSERT INTO inpatient_order_verification VALUES ('w','e','order','return',2,'nurse','nurse-role','2026-08-24T00:00:00.000Z',NULL)")).toThrow(/CHECK/)
  database.driver.exec("INSERT INTO inpatient_order_verification VALUES ('w','e','order','dispense-return',2,'pharmacist','pharmacist-role','2026-08-24T00:00:00.000Z','需核实')")
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  expect(database.driver.prepare("SELECT name FROM sqlite_schema WHERE name IN ('inpatient_order_admission', 'inpatient_order_admission_identity', 'prescription_review_queue_idx', 'prescription_case_status_idx')").all()).toHaveLength(4)
})
