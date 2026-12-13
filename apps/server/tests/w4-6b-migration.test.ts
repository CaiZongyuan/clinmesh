import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ClinicalEvidenceRepository } from '../src/modules/clinical-evidence/infra/clinical-evidence-repository.ts'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'

it('0167 保留旧回执空单号并按患者和医院单号索引未关联报告', () => {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-0167-'))
  const db = openClinMeshDatabase({ databasePath: join(root, 'legacy.sqlite'), busyTimeoutMs: 5000 })
  try {
    const source = new URL('../drizzle', import.meta.url).pathname
    for (const file of readdirSync(source).filter(f => f.endsWith('.sql') && f < '0167')) {
      copyFileSync(join(source, file), join(root, file))
    }
    applyMigrations(db, root)
    db.driver.exec(`
      INSERT INTO workspace(workspace_id,name,active_epoch,policy_version,created_at) VALUES ('w','测试','e',1,'2026-01-01');
      INSERT INTO workspace_epoch(workspace_id,epoch,state,scenario_id,created_at) VALUES ('w','e','active','s','2026-01-01');
      INSERT INTO external_report_receipt VALUES ('w','e','r','p','diagnostic-report-feed','lis','no','1','final','dr',1,NULL,NULL,'sha',NULL,'2026-01-01');
    `)
    applyMigrations(db)
    expect(db.driver.prepare('SELECT placer_order_no FROM external_report_receipt').get()).toEqual({ placer_order_no: null })
    expect(db.driver.prepare(`EXPLAIN QUERY PLAN SELECT * FROM external_report_receipt
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND placer_order_no=?
      AND ingestion_channel='diagnostic-report-feed' AND service_request_id IS NULL`).all('w','e','p','no'))
      .toContainEqual(expect.objectContaining({ detail: expect.stringContaining('external_report_receipt_placer_idx') }))
    db.driver.exec("UPDATE external_report_receipt SET placer_order_no='A'")
    const evidence = new ClinicalEvidenceRepository(db)
    const scope = { workspaceId: 'w', epoch: 'e' }
    expect(evidence.attachUnclaimedReports({ ...scope, epoch: 'other' }, 'p', 'A', 'wrong')).toEqual([])
    expect(evidence.attachUnclaimedReports(scope, 'p', 'A', 'first')).toMatchObject([{ service_request_id: 'first' }])
    expect(evidence.attachUnclaimedReports(scope, 'p', 'A', 'second')).toEqual([])
    expect(db.driver.prepare('SELECT service_request_id FROM external_report_receipt').get()).toEqual({ service_request_id: 'first' })
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
