import { statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import baselineData from '../performance-baselines.json' with { type: 'json' }
import { instrumentSqliteDriver } from '../src/infrastructure/sqlite/performance-observer.ts'
import {
  assertPerformanceBaseline,
  performanceWorkloadResultSchema,
  summarizeDurations,
} from '../src/performance/performance-contract.ts'
import { readDatabaseAllocatedBytes } from '../src/performance/sqlite-database-size.ts'
import { SqlitePerformanceProbe } from '../src/performance/sqlite-performance-probe.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => (
    rm(directory, { force: true, recursive: true })
  )))
})

async function createFixture(pageSize = 4_096) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-database-growth-'))
  temporaryDirectories.push(directory)
  const databasePath = join(directory, 'fixture.sqlite')
  const database = new Database(databasePath)
  database.pragma(`page_size = ${pageSize}`)
  database.pragma('journal_mode = WAL')
  database.exec('CREATE TABLE fixture (payload BLOB NOT NULL) STRICT')
  return { database, databasePath }
}

function physicalBytes(databasePath: string): number {
  return [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]
    .reduce((total, path) => total + statSync(path).size, 0)
}

describe('SQLite persistent allocation measurement', () => {
  it('reports only new pages when a workload triggers the 1000-frame automatic checkpoint', async () => {
    const { database, databasePath } = await createFixture()
    try {
      database.pragma('wal_autocheckpoint = 0')
      database.exec('CREATE TABLE measured (payload BLOB NOT NULL) STRICT')
      database.prepare('INSERT INTO fixture VALUES (zeroblob(?))').run(1_010 * 4_096)
      database.pragma('wal_autocheckpoint = 1000')
      const before = readDatabaseAllocatedBytes(databasePath)
      const physicalBefore = physicalBytes(databasePath)
      expect(statSync(databasePath).size).toBeLessThan(before)

      database.prepare('INSERT INTO measured VALUES (zeroblob(?))').run(2 * 4_096)

      const after = readDatabaseAllocatedBytes(databasePath)
      const growth = after - before
      expect(statSync(databasePath).size).toBe(after)
      expect(growth).toBe(2 * 4_096)
      expect(physicalBytes(databasePath) - physicalBefore).toBeGreaterThan(growth)
      database.pragma('wal_checkpoint(TRUNCATE)')
      expect(readDatabaseAllocatedBytes(databasePath)).toBe(after)
      expect(statSync(databasePath).size - before).toBe(growth)
    } finally {
      database.close()
    }
  })

  it.each([1_024, 4_096])('includes committed WAL pages at page size %i without checkpointing or counting sampling SQL', async (pageSize) => {
    const { database, databasePath } = await createFixture(pageSize)
    try {
      const probe = new SqlitePerformanceProbe()
      const driver = instrumentSqliteDriver(database, probe)
      driver.prepare('INSERT INTO fixture VALUES (zeroblob(?))').run(10 * pageSize)
      const snapshot = probe.snapshot()
      const physicalBefore = physicalBytes(databasePath)
      const allocated = readDatabaseAllocatedBytes(databasePath)
      expect(allocated).toBeGreaterThan(statSync(databasePath).size)
      expect(allocated % pageSize).toBe(0)
      expect(physicalBytes(databasePath)).toBe(physicalBefore)
      expect(probe.snapshot()).toEqual(snapshot)
      database.pragma('wal_checkpoint(TRUNCATE)')
      expect(statSync(databasePath).size).toBe(allocated)
      expect(readDatabaseAllocatedBytes(databasePath)).toBe(allocated)
    } finally {
      database.close()
    }
  })

  it('keeps freed pages in persistent allocation and does not count their reuse as growth', async () => {
    const { database, databasePath } = await createFixture()
    try {
      const insert = database.prepare('INSERT INTO fixture VALUES (zeroblob(?))')
      insert.run(100 * 4_096)
      const before = readDatabaseAllocatedBytes(databasePath)
      database.exec('DELETE FROM fixture')
      expect(database.pragma('freelist_count', { simple: true })).toBeGreaterThan(0)
      expect(readDatabaseAllocatedBytes(databasePath)).toBe(before)
      insert.run(100 * 4_096)
      expect(readDatabaseAllocatedBytes(databasePath)).toBe(before)
    } finally {
      database.close()
    }
  })

  it('still rejects real writes exceeding the unchanged database-growth budget', async () => {
    const { database, databasePath } = await createFixture()
    try {
      const probe = new SqlitePerformanceProbe()
      const driver = instrumentSqliteDriver(database, probe)
      const insert = driver.prepare('INSERT INTO fixture VALUES (zeroblob(?))')
      const measureWrites = (bytesPerRow: number) => {
        const before = readDatabaseAllocatedBytes(databasePath)
        probe.reset()
        driver.exec('BEGIN IMMEDIATE')
        for (let row = 0; row < 25; row += 1) insert.run(bytesPerRow)
        driver.exec('COMMIT')
        const after = readDatabaseAllocatedBytes(databasePath)
        const snapshot = probe.snapshot()
        expect(snapshot).toMatchObject({ queryCount: 0, rowsWritten: 25, statementCount: 27, writeCount: 25 })
        return performanceWorkloadResultSchema.parse({
          actors: 1,
          busyCount: 0,
          databaseBytes: { after, before, growth: after - before },
          errorCount: 0,
          iterations: 1,
          latencyMs: summarizeDurations([]),
          name: 'trace-control-sqlite',
          path: 'sqlite',
          queryCount: snapshot.queryCount,
          queryPlan: [],
          retryCount: 0,
          rowsWritten: snapshot.rowsWritten,
          statementCount: snapshot.statementCount,
          throughputPerSecond: 0,
          trace: { bytes: 0, rows: 0 },
          transactionMs: summarizeDurations(snapshot.transactionDurationsMs),
          writeCount: snapshot.writeCount,
        })
      }
      const budget = baselineData.workloads['trace-control-sqlite']
      const baseline = { schemaVersion: baselineData.schemaVersion, workloads: { 'trace-control-sqlite': budget } }
      expect(() => assertPerformanceBaseline([measureWrites(1)], baseline)).not.toThrow()
      const oversized = measureWrites(65_536)
      expect(oversized.databaseBytes.growth).toBeGreaterThan(budget.maximumDatabaseGrowthBytes)
      expect(() => assertPerformanceBaseline([oversized], baseline)).toThrow(
        `trace-control-sqlite exceeded its database-growth budget: ${oversized.databaseBytes.growth} > ${budget.maximumDatabaseGrowthBytes} bytes`,
      )
    } finally {
      database.close()
    }
  })
})
