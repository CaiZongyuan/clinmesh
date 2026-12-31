import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { applyMigrations, canonicalStateHash, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { provisionWorkspaceSystemActors } from '../src/modules/identity/index.ts'

it('0188 仅保留 sandbox 仿真主体，新库与从 0187 升级的工作区完全一致', () => {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-0188-'))
  const open = (name: string) => openClinMeshDatabase({ databasePath: join(root, name), busyTimeoutMs: 5000 })
  const legacy = open('legacy.sqlite')
  const fresh = open('fresh.sqlite')
  try {
    const source = new URL('../drizzle/', import.meta.url)
    for (const file of readdirSync(source).filter(file => file.endsWith('.sql') && file < '0187')) {
      copyFileSync(new URL(file, source), join(root, file))
    }
    applyMigrations(legacy, root)
    applyMigrations(fresh)
    for (const db of [legacy, fresh]) {
      db.driver.exec(`
        UPDATE registration_number_authority SET authority_id='00000000-0000-4000-8000-000000001013' WHERE singleton=1;
        INSERT INTO workspace(workspace_id,name,world_mode,created_at) VALUES
          ('s','合成','sandbox','2026-01-01T00:00:00.000Z'),
          ('l','常驻','live','2026-01-01T00:00:00.000Z');
      `)
    }
    const migration = '0187_coronary-handoff.sql'
    copyFileSync(new URL(migration, source), join(root, migration))
    expect(applyMigrations(legacy, root).applied).toEqual([migration])
    const simulationActors = (db: typeof legacy) => db.driver.prepare(`
      SELECT workspace_id, actor_id FROM workspace_actor WHERE actor_id LIKE 'system:simulation-%' ORDER BY actor_id
    `).all()
    expect(simulationActors(legacy)).toHaveLength(6)
    expect(applyMigrations(legacy).applied).toEqual(['0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    for (const db of [legacy, fresh]) {
      for (const workspaceId of ['s', 'l']) provisionWorkspaceSystemActors(db, { workspaceId })
      expect(simulationActors(db)).toEqual([
        { workspace_id: 's', actor_id: 'system:simulation-cashier' },
        { workspace_id: 's', actor_id: 'system:simulation-registrar' },
        { workspace_id: 's', actor_id: 'system:simulation-triage' },
      ])
      expect(db.driver.pragma('foreign_key_check')).toEqual([])
    }
    expect(canonicalStateHash(legacy)).toBe(canonicalStateHash(fresh))
  } finally {
    legacy.close()
    fresh.close()
    rmSync(root, { recursive: true, force: true })
  }
})
