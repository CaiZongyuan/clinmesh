import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import {
  applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion,
  openClinMeshDatabase, restoreDatabase, type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'

const migration = '0155_duty-roster-entry.sql'
const drizzleDir = fileURLToPath(new URL('../drizzle', import.meta.url))
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

function seed(database: ClinMeshDatabase) {
  database.driver.exec(`
    UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000154';
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
      VALUES ('ws-duty', '合成排班测试', 'epoch-1', 1, '2026-08-24T00:00:00.000Z');
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
      VALUES ('ws-duty', 'epoch-1', 'active', 'scenario-duty', '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z');
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
      VALUES ('ws-duty', 'admin-duty', 'human', 'active', '2026-08-24T00:00:00.000Z');
    INSERT INTO practitioner_role_binding
      (workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active)
      VALUES ('ws-duty', 'pr-duty', 'prac-duty', 'outpatient-doctor', 'dept-a', 'loc-a', 1);
  `)
}

function insert(database: ClinMeshDatabase, changes: Record<string, string | null> = {}) {
  const row = {
    workspace_id: 'ws-duty', epoch: 'epoch-1', roster_entry_id: 'roster-1',
    practitioner_role_id: 'pr-duty', organization_id: 'dept-b', duty_kind: 'backup',
    starts_at: '2026-08-24T08:00:00.000Z', ends_at: '2026-08-24T16:00:00.000Z',
    status: 'active', note: null, set_by_actor_id: 'admin-duty', set_at: '2026-08-24T00:00:00.000Z',
    revoked_by_actor_id: null, revoked_at: null, revoke_reason: null, ...changes,
  }
  database.driver.prepare(`INSERT INTO duty_roster_entry (${Object.keys(row).join(', ')})
    VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row))
}

it('排班在新建、旧库升级和备份恢复路径保持权威状态哈希，并由 STRICT、CHECK 与外键守护', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-duty-migration-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const open = (name: string) => {
    const database = openClinMeshDatabase({ databasePath: join(dir, name), busyTimeoutMs: 5000 })
    cleanups.push(() => { if (database.driver.open) database.close() })
    return database
  }
  const fresh = open('fresh.sqlite')
  expect(applyMigrations(fresh).applied).toContain(migration)
  seed(fresh)
  seedPatientChannelPrincipals(fresh)
  const emptyHash = canonicalStateHash(fresh)
  insert(fresh)
  const hash = canonicalStateHash(fresh)
  expect(hash).not.toBe(emptyHash)
  expect(z.object({ sql: z.string() }).parse(fresh.driver.prepare(
    "SELECT sql FROM sqlite_schema WHERE name = 'duty_roster_entry'",
  ).get()).sql).toContain('STRICT')
  const preDir = join(dir, 'pre')
  await mkdir(preDir)
  const files = (await readdir(drizzleDir)).filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < migration)
  await Promise.all(files.map(file => copyFile(join(drizzleDir, file), join(preDir, file))))
  const legacy = open('legacy.sqlite')
  applyMigrations(legacy, preDir)
  seed(legacy)
  expect(applyMigrations(legacy)).toEqual({ applied: [migration, '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'], schemaVersion: expectedSchemaVersion() })
  insert(legacy)
  expect(canonicalStateHash(legacy)).toBe(hash)
  const backupPath = join(dir, 'backup.sqlite')
  expect(await backupDatabase(legacy, backupPath)).toMatchObject({ canonicalStateHash: hash, integrity: 'ok' })
  legacy.close()
  expect(await restoreDatabase({
    authorityDatabasePath: join(dir, 'legacy.sqlite'), backupPath,
    destinationPath: join(dir, 'restored.sqlite'), busyTimeoutMs: 5000,
    expectedSchemaVersion: expectedSchemaVersion(),
  })).toMatchObject({ canonicalStateHash: hash, integrity: 'ok' })
  const restored = open('restored.sqlite')
  expect(canonicalStateHash(restored)).toBe(hash)
  const invalid: Record<string, string | null>[] = [
    { ends_at: '2026-08-24T08:00:00.000Z' }, { ends_at: '2026-08-24T07:00:00.000Z' },
    { starts_at: '2026-08-24T08:00:00Z' }, { ends_at: '2026-08-24T16:00:00+00:00' },
    { duty_kind: 'night' }, { status: 'revoked' },
    { status: 'revoked', revoked_at: '2026-08-24T09:00:00.000Z' },
    { status: 'revoked', revoked_by_actor_id: 'admin-duty' },
    { revoked_at: '2026-08-24T09:00:00.000Z' }, { revoked_by_actor_id: 'admin-duty' },
    { revoke_reason: '错误撤销原因' }, { note: '' }, { note: '长'.repeat(501) },
    { practitioner_role_id: 'missing' }, { set_by_actor_id: 'missing' }, { epoch: 'missing' },
    { status: 'revoked', revoked_at: '2026-08-24T09:00:00.000Z', revoked_by_actor_id: 'missing' },
  ]
  for (const [i, changes] of invalid.entries()) {
    expect(() => insert(restored, { roster_entry_id: `bad-${i}`, ...changes }), JSON.stringify(changes))
      .toThrow(/CHECK constraint failed|FOREIGN KEY constraint failed/)
  }
  insert(restored, {
    roster_entry_id: 'revoked-1', status: 'revoked', revoked_at: '2026-08-24T09:00:00.000Z',
    revoked_by_actor_id: 'admin-duty', revoke_reason: '交班',
  })
  expect(() => restored.driver.prepare("DELETE FROM practitioner_role_binding WHERE practitioner_role_id = 'pr-duty'").run())
    .toThrow(/FOREIGN KEY constraint failed/)
  expect(restored.driver.pragma('foreign_key_check')).toEqual([])
  expect(restored.diagnostics().integrity).toBe('ok')
})
