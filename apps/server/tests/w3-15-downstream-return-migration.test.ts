import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'

const migration = '0160_downstream-return.sql'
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
    INSERT INTO scenario_epoch_state VALUES ('w','e','r','s',1,'2026-08-24T00:00:00.000Z',1,'initial');
    INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES ('w','e','dept','department','D','合成科','Synthetic');
    INSERT INTO outpatient_case (workspace_id,epoch,case_id,scenario_run_id,patient_id,registration_id,encounter_id,account_id,department_id,location_id,initial_task_id,status,arrived_at,updated_at)
      VALUES ('w','e','case','r','patient','reg','encounter','account','dept','location','triage','first-visit','2026-08-24T00:00:00.000Z','2026-08-24T00:00:00.000Z');
    INSERT INTO prescription VALUES ('w','e','rx','case','RX-1','paid',2,'doctor','2026-08-24T00:00:00.000Z','2026-08-24T00:00:00.000Z');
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
  expect(applyMigrations(database)).toEqual({ applied: [migration], schemaVersion: expectedSchemaVersion() })
  expect(tables.map(table => database.driver.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
  const { database: fresh } = await setup()
  expect(canonicalStateHash(database)).toBe(canonicalStateHash(fresh))
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  for (const table of [...tables, 'inpatient_order_verification']) expect(database.driver.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(table)).toEqual({ strict: 1 })
  const backupPath = join(directory, 'backup.sqlite'), backup = await backupDatabase(database, backupPath)
  const restored = await restoreDatabase({ authorityDatabasePath: database.databasePath, backupPath, destinationPath: join(directory, 'restored.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
  expect(restored.canonicalStateHash).toBe(backup.canonicalStateHash)
  const restoredDb = openClinMeshDatabase({ databasePath: join(directory, 'restored.sqlite'), busyTimeoutMs: 5000 })
  try { expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([]) } finally { restoredDb.close() }
})

it('部分唯一索引仅允许一张有效处方，退回理由必填，住院医嘱和校对记录支持退回', async () => {
  const { database } = await setup()
  const insert = () => database.driver.exec(`INSERT INTO prescription SELECT workspace_id,epoch,'rx-2',case_id,'RX-2','signed',1,authored_by,authored_at,signed_at FROM prescription WHERE prescription_id='rx'`)
  expect(insert).toThrow(/UNIQUE/)
  database.driver.exec("UPDATE prescription SET status='returned' WHERE prescription_id='rx'")
  insert()
  expect(() => database.driver.exec("UPDATE prescription_review SET status='returned',note=' ' WHERE review_id='review'")).toThrow(/CHECK/)
  database.driver.exec("UPDATE prescription_review SET status='returned',note='需核实' WHERE review_id='review'; UPDATE inpatient_order SET state='returned' WHERE order_id='order'")
  expect(() => database.driver.exec("INSERT INTO inpatient_order_verification VALUES ('w','e','order','return',2,'nurse','nurse-role','2026-08-24T00:00:00.000Z',NULL)")).toThrow(/CHECK/)
  database.driver.exec("INSERT INTO inpatient_order_verification VALUES ('w','e','order','dispense-return',2,'pharmacist','pharmacist-role','2026-08-24T00:00:00.000Z','需核实')")
  expect(database.driver.pragma('foreign_key_check')).toEqual([])
  expect(database.driver.prepare("SELECT name FROM sqlite_schema WHERE name IN ('inpatient_order_admission', 'inpatient_order_admission_identity', 'prescription_review_queue_idx')").all()).toHaveLength(3)
})
