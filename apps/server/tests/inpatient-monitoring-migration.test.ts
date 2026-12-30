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

const MIGRATION_FILE = '0205_inpatient-daily-care-monitoring.sql'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe('0205 inpatient daily care & health monitoring migration', () => {
  it('upgrades from 0204 cleanly, creates STRICT monitoring tables, and survives backup/restore', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-0205-migration-'))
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

    const result = applyMigrations(db)
    expect(result).toEqual({
      applied: [MIGRATION_FILE],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(db.diagnostics().integrity).toBe('ok')
    expect(db.driver.pragma('foreign_key_check')).toEqual([])

    const createdTables = (db.driver.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('inpatient_fluid_io_entry', 'inpatient_glucose_reading', 'inpatient_daily_care_entry') ORDER BY name",
    ).all() as Array<{ name: string }>).map(row => row.name)
    expect(createdTables).toEqual([
      'inpatient_daily_care_entry',
      'inpatient_fluid_io_entry',
      'inpatient_glucose_reading',
    ])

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
