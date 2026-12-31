import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { AmbientRunRepository } from '../src/modules/agent-runtime/infra/ambient-run-repository.ts'

const MIGRATION_FILE = '0204_ambient-turn-extraction-state.sql'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe('0204 ambient turn extraction & case pause state migration', () => {
  it('upgrades from 0203 preserving ambient_trigger_run & visit_fact_snapshot and survives backup/restore', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-0204-migration-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'hospital.sqlite')
    const priorDir = join(root, 'migrations')
    const sourceDir = resolve(import.meta.dirname, '../drizzle')
    await mkdir(priorDir)
    for (const file of await readdir(sourceDir)) {
      if (file < MIGRATION_FILE && file.endsWith('.sql')) {
        await copyFile(join(sourceDir, file), join(priorDir, file))
      }
    }

    const db = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5000 })
    cleanups.push(async () => { if (db.driver.open) db.close() })
    applyMigrations(db, priorDir)

    const legacyRun = {
      runId: 'run-legacy-0202',
      caseId: 'case-0202',
      source: 'ambient-trigger',
      triggerKind: 'consultation-answer',
      triggerLabel: '医患问诊 · 增量病历整理',
      status: 'completed',
      startedAt: '2026-12-20T09:00:00.000Z',
      finishedAt: '2026-12-20T09:00:02.000Z',
      toolCalls: [],
      affectedFields: ['presentIllness'],
      summary: '已完成整理',
      canRetry: true,
    }
    db.driver.prepare('INSERT INTO ambient_trigger_run(scope_key, run_id, run_json) VALUES (?, ?, ?)').run(
      'ws::e::case-0202',
      legacyRun.runId,
      JSON.stringify(legacyRun),
    )
    db.driver.prepare(`
      INSERT INTO visit_fact_snapshot(workspace_id, epoch, patient_id, visit_id, version, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('ws', 'e', 'pat-1', 'visit-1', 1, JSON.stringify({ version: 1, facts: [], clues: [] }))

    const result = applyMigrations(db)
    expect(result).toEqual({
      applied: [MIGRATION_FILE, '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(db.diagnostics().integrity).toBe('ok')
    expect(db.driver.pragma('foreign_key_check')).toEqual([])

    const repo = new AmbientRunRepository(db)
    expect(repo.list('ws::e::case-0202')).toEqual([legacyRun])
    expect(repo.readCaseState({ workspaceId: 'ws', epoch: 'e' }, 'case-0202')).toEqual({
      paused: false,
      pausedDirty: false,
      pausedTriggerKinds: [],
    })

    repo.upsertTurnState({ workspaceId: 'ws', epoch: 'e' }, 'case-0202', 'visit-1', {
      turnId: 'turn-1',
      turnSequence: 2,
      status: 'failed',
      attemptCount: 1,
      errorCode: 'AI_TIMEOUT',
      errorSummary: '第 1 轮超时',
      updatedAt: '2026-12-20T09:01:00.000Z',
    })
    repo.writeCaseState({ workspaceId: 'ws', epoch: 'e' }, 'case-0202', {
      paused: true,
      pausedDirty: true,
      pausedTriggerKinds: ['consultation-answer'],
    }, '2026-12-20T09:01:05.000Z')

    const hash = canonicalStateHash(db)
    const backupPath = join(root, 'backup.sqlite')
    const restoredPath = join(root, 'restored.sqlite')
    expect((await backupDatabase(db, backupPath)).canonicalStateHash).toBe(hash)
    const restored = await restoreDatabase({
      authorityDatabasePath: dbPath,
      backupPath,
      destinationPath: restoredPath,
      busyTimeoutMs: 5000,
      expectedSchemaVersion: expectedSchemaVersion(),
    })
    expect(restored.canonicalStateHash).toBe(hash)
  })
})
