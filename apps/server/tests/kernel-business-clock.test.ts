import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  BusinessClockError,
  CommandExecutor,
  FhirRepository,
  WorkspaceRepository,
  applyMigrations,
  canonicalStateHash,
  createBusinessClock,
  openClinMeshDatabase,
  type ActorContext,
  type BusinessClockErrorCode,
  type BusinessClockTickEvent,
  type ClinMeshDatabase,
  type DueScanInput,
  type DueScanner,
} from '../src/kernel/index.ts'

class RecordingDueScanner implements DueScanner {
  readonly id: string
  readonly scans: DueScanInput[] = []
  #failNextError: Error | undefined

  constructor(id: string) {
    this.id = id
  }

  failNextWith(error: Error): void {
    this.#failNextError = error
  }

  scanDue(input: DueScanInput): void {
    if (this.#failNextError !== undefined) {
      const error = this.#failNextError
      this.#failNextError = undefined
      throw error
    }
    this.scans.push(input)
  }
}

function expectBusinessClockErrorCode(fn: () => unknown, expectedCode: BusinessClockErrorCode): void {
  try {
    fn()
    expect.unreachable(`expected BusinessClockError(${expectedCode})`)
  } catch (error) {
    expect(error).toBeInstanceOf(BusinessClockError)
    if (error instanceof BusinessClockError) {
      expect(error.code).toBe(expectedCode)
    }
  }
}

const openDatabases: ClinMeshDatabase[] = []
const tempDirs: string[] = []

function createSeededClockDatabase(): ClinMeshDatabase {
  const database = openClinMeshDatabase({
    busyTimeoutMs: 5_000,
    databasePath: ':memory:',
  })
  openDatabases.push(database)
  applyMigrations(database)
  database.driver.prepare(`
    INSERT INTO scenario_definition (scenario_id, version, kind, schema_version)
    VALUES ('clock-test-scenario', '1.0.0', 'candidate', '3')
  `).run()
  new WorkspaceRepository(database).install({
    epoch: 'epoch-1',
    scenarioId: 'clock-test-scenario',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'ws-clock',
    workspaceName: '时钟测试空间',
  })
  return database
}

afterEach(() => {
  while (openDatabases.length > 0) {
    const db = openDatabases.pop()!
    if (db.driver.open) db.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('BusinessClock (virtual mode)', () => {
  it('seeds, queries, and reads epoch clock state, now, tryNow, and revision from scenario_epoch_state', () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', database })

    expect(clock.mode).toBe('virtual')
    expect(clock.state.hasEpochState('ws-clock', 'epoch-1')).toBe(false)
    expect(clock.state.readEpochState({ workspaceId: 'ws-clock', epoch: 'epoch-1' })).toBeUndefined()
    expect(clock.tryNow({ workspaceId: 'ws-clock', epoch: 'epoch-1' })).toBeUndefined()
    expect(() => clock.now({ workspaceId: 'ws-clock', epoch: 'epoch-1' })).toThrow(BusinessClockError)
    expect(() => clock.revision({ workspaceId: 'ws-clock', epoch: 'epoch-1' })).toThrow(BusinessClockError)

    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 42,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'a'.repeat(64),
    })

    expect(clock.state.hasEpochState('ws-clock', 'epoch-1')).toBe(true)
    expect(clock.now({ workspaceId: 'ws-clock', epoch: 'epoch-1' })).toBe('2026-08-24T09:00:00+08:00')
    expect(clock.now({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
    })).toBe('2026-08-24T09:00:00+08:00')
    expect(clock.tryNow({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'wrong-run',
    })).toBeUndefined()
    expect(clock.revision({ workspaceId: 'ws-clock', epoch: 'epoch-1' })).toBe(1)

    expect(clock.state.readEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
    })).toEqual({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 42,
      virtualTime: '2026-08-24T09:00:00+08:00',
      clockRevision: 1,
      initialStateHash: 'a'.repeat(64),
    })
  })

  it('advances virtual time monotonically, increments revision, handles same-instant no-op, and notifies onTick synchronously', () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', database })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }

    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 7,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'b'.repeat(64),
    })

    const received: BusinessClockTickEvent[] = []
    const secondReceived: number[] = []
    const unsubscribeFirst = clock.onTick((event) => {
      received.push(event)
    })
    const unsubscribeSecond = clock.onTick((event) => {
      secondReceived.push(event.revision)
    })

    // Rejects backward advance and invalid ISO string deterministically.
    expectBusinessClockErrorCode(
      () => clock.advanceTo(context, '2026-08-24T08:59:59+08:00'),
      'CLOCK_BACKWARD_ADVANCE',
    )
    expectBusinessClockErrorCode(
      () => clock.advanceTo(context, 'not-a-timestamp'),
      'INVALID_CLOCK_TIME',
    )
    expect(received).toHaveLength(0)

    // Same instant in UTC format: no-op revision (stays 1), no tick fired.
    const sameInstant = clock.advanceTo(context, '2026-08-24T01:00:00.000Z')
    expect(sameInstant).toEqual({
      virtualTime: '2026-08-24T01:00:00.000Z',
      clockRevision: 1,
      changed: false,
    })
    expect(clock.revision(context)).toBe(1)
    expect(received).toHaveLength(0)

    // Forward advance: increments revision 1 -> 2 and triggers onTick synchronously.
    const firstAdvance = clock.advanceTo(context, '2026-08-24T12:00:00+08:00')
    expect(firstAdvance).toEqual({
      virtualTime: '2026-08-24T12:00:00+08:00',
      clockRevision: 2,
      changed: true,
    })
    expect(clock.now(context)).toBe('2026-08-24T12:00:00+08:00')
    expect(clock.revision(context)).toBe(2)
    expect(received).toEqual([{
      mode: 'virtual',
      context,
      now: '2026-08-24T12:00:00+08:00',
      revision: 2,
      previousNow: '2026-08-24T01:00:00.000Z',
    }])
    expect(secondReceived).toEqual([2])

    // Unsubscribe first listener idempotently; second listener still fires on next advance.
    unsubscribeFirst()
    unsubscribeFirst()
    const secondAdvance = clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    expect(secondAdvance).toEqual({
      virtualTime: '2026-08-25T09:00:00+08:00',
      clockRevision: 3,
      changed: true,
    })
    expect(received).toHaveLength(1)
    expect(secondReceived).toEqual([2, 3])
    unsubscribeSecond()

    // Missing clock state fails deterministically with CLOCK_STATE_MISSING.
    expectBusinessClockErrorCode(
      () => clock.advanceTo({ workspaceId: 'ws-clock', epoch: 'epoch-missing' }, '2026-08-26T00:00:00Z'),
      'CLOCK_STATE_MISSING',
    )
  })
})

describe('BusinessClock (wall mode)', () => {
  it('reads only the injected wall-clock function without mutating global time, computes deterministic revision, rejects advanceTo, and supports manual tick injection', () => {
    const originalDate = globalThis.Date
    const originalDateNow = Date.now
    const realStartMs = Date.now()

    let injectedMs = Date.parse('2001-02-03T04:05:00.000Z')
    const wallClock = createBusinessClock({
      mode: 'wall',
      now: () => new Date(injectedMs),
      tickIntervalMs: 60_000,
    })
    const context = { workspaceId: 'ws-live', epoch: 'epoch-live' }

    expect(wallClock.mode).toBe('wall')
    expect(wallClock.tickIntervalMs).toBe(60_000)
    expect(wallClock.now(context)).toBe('2001-02-03T04:05:00.000Z')
    expect(wallClock.tryNow(context)).toBe('2001-02-03T04:05:00.000Z')
    // 2001-02-03T04:05:00.000Z = 981173100000 ms -> / 60_000 = 16352885
    expect(wallClock.revision(context)).toBe(16_352_885)

    // Still inside the same 60s bucket: revision remains deterministic and identical.
    injectedMs = Date.parse('2001-02-03T04:05:59.999Z')
    expect(wallClock.now(context)).toBe('2001-02-03T04:05:59.999Z')
    expect(wallClock.revision(context)).toBe(16_352_885)

    // Crosses into the next 60s bucket: revision increments deterministically by 1.
    injectedMs = Date.parse('2001-02-03T04:06:00.000Z')
    expect(wallClock.revision(context)).toBe(16_352_886)

    // Global Date and Date.now are completely untouched (no fake timers, no global monkey-patching).
    expect(globalThis.Date).toBe(originalDate)
    expect(Date.now).toBe(originalDateNow)
    expect(Math.abs(Date.now() - realStartMs)).toBeLessThan(10_000)

    // advanceTo deterministically fails in wall mode.
    expectBusinessClockErrorCode(
      () => wallClock.advanceTo(context, '2001-02-03T05:00:00.000Z'),
      'CLOCK_ADVANCE_NOT_SUPPORTED',
    )

    // Manual tick injection triggers onTick synchronously with atomic (now, revision).
    const ticks: BusinessClockTickEvent[] = []
    const unsubscribe = wallClock.onTick((event) => {
      ticks.push(event)
    })
    const firstTick = wallClock.triggerTick(context)
    expect(firstTick).toEqual({
      mode: 'wall',
      context,
      now: '2001-02-03T04:06:00.000Z',
      revision: 16_352_886,
    })

    injectedMs = Date.parse('2001-02-03T04:07:15.000Z')
    const secondTick = wallClock.triggerTick(context)
    expect(secondTick).toEqual({
      mode: 'wall',
      context,
      now: '2001-02-03T04:07:15.000Z',
      revision: 16_352_887,
      previousNow: '2001-02-03T04:06:00.000Z',
    })
    expect(ticks).toEqual([firstTick, secondTick])

    unsubscribe()
    injectedMs = Date.parse('2001-02-03T04:08:00.000Z')
    wallClock.triggerTick(context)
    expect(ticks).toHaveLength(2)
  })

  it('rejects invalid wall tick interval config and invalid wall Date values', () => {
    for (const badInterval of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectBusinessClockErrorCode(
        () => createBusinessClock({ mode: 'wall', now: () => new Date(), tickIntervalMs: badInterval }),
        'INVALID_CLOCK_CONFIG',
      )
    }

    const brokenClock = createBusinessClock({
      mode: 'wall',
      now: () => new Date('not-a-date'),
      tickIntervalMs: 60_000,
    })
    const context = { workspaceId: 'ws-live', epoch: 'epoch-live' }
    expectBusinessClockErrorCode(() => brokenClock.now(context), 'INVALID_CLOCK_TIME')
    expectBusinessClockErrorCode(() => brokenClock.revision(context), 'INVALID_CLOCK_TIME')
    expectBusinessClockErrorCode(() => brokenClock.triggerTick(context), 'INVALID_CLOCK_TIME')
  })
})

describe('DueScanner registration and revision deduplication', () => {
  it('deduplicates repeated wall-clock ticks with the same revision per workspace/epoch while isolating scopes and preserving retry on failure', () => {
    let injectedMs = Date.parse('2026-08-25T09:00:05.000Z')
    const wallClock = createBusinessClock({
      mode: 'wall',
      now: () => new Date(injectedMs),
      tickIntervalMs: 60_000,
    })

    const scanner = new RecordingDueScanner('test-followup-due-scanner')
    const rawTicks: number[] = []
    wallClock.onTick(event => rawTicks.push(event.revision))
    const unregister = wallClock.registerDueScanner(scanner)

    const ctxEpoch1 = { workspaceId: 'ws-1', epoch: 'epoch-1' }
    const ctxEpoch2 = { workspaceId: 'ws-1', epoch: 'epoch-2' }

    // First tick in bucket -> scanned once.
    wallClock.triggerTick(ctxEpoch1)
    expect(scanner.scans).toEqual([{
      businessTime: '2026-08-25T09:00:05.000Z',
      clockRevision: 29_794_140,
      context: ctxEpoch1,
      mode: 'wall',
    }])

    // Second tick still inside the exact same 60s bucket -> raw onTick fires, scanner is deduplicated.
    injectedMs = Date.parse('2026-08-25T09:00:48.000Z')
    wallClock.triggerTick(ctxEpoch1)
    expect(rawTicks).toEqual([29_794_140, 29_794_140])
    expect(scanner.scans).toHaveLength(1)

    // Different epoch at the same revision -> NOT suppressed by epoch-1's dedup entry.
    wallClock.triggerTick(ctxEpoch2)
    expect(scanner.scans).toHaveLength(2)
    expect(scanner.scans[1]).toEqual({
      businessTime: '2026-08-25T09:00:48.000Z',
      clockRevision: 29_794_140,
      context: ctxEpoch2,
      mode: 'wall',
    })

    // Advance into the next bucket, simulate a transient failure -> revision must NOT be marked scanned!
    injectedMs = Date.parse('2026-08-25T09:01:02.000Z')
    scanner.failNextWith(new Error('transient scan failure'))
    expect(() => wallClock.triggerTick(ctxEpoch1)).toThrow('transient scan failure')
    expect(scanner.scans).toHaveLength(2)

    // Retry within the same bucket -> succeeds now and records the scan.
    injectedMs = Date.parse('2026-08-25T09:01:20.000Z')
    wallClock.triggerTick(ctxEpoch1)
    expect(scanner.scans).toHaveLength(3)
    expect(scanner.scans[2]).toEqual({
      businessTime: '2026-08-25T09:01:20.000Z',
      clockRevision: 29_794_141,
      context: ctxEpoch1,
      mode: 'wall',
    })

    // Duplicate scanner ID rejected; empty ID rejected; unregister allows clean re-registration.
    expectBusinessClockErrorCode(
      () => wallClock.registerDueScanner(new RecordingDueScanner('test-followup-due-scanner')),
      'DUPLICATE_DUE_SCANNER',
    )
    expectBusinessClockErrorCode(
      () => wallClock.registerDueScanner(new RecordingDueScanner('   ')),
      'INVALID_DUE_SCANNER',
    )

    unregister()
    unregister()
    injectedMs = Date.parse('2026-08-25T09:02:00.000Z')
    wallClock.triggerTick(ctxEpoch1)
    expect(scanner.scans).toHaveLength(3)

    const reUnregister = wallClock.registerDueScanner(scanner)
    wallClock.triggerTick(ctxEpoch1)
    expect(scanner.scans).toHaveLength(4)
    reUnregister()
  })

  it('invokes registered DueScanner on virtual clock advances with explicit businessTime, clockRevision, and context', () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', database })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }

    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 1,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'c'.repeat(64),
    })

    const scanner = new RecordingDueScanner('virtual-due-scanner')
    const unregister = clock.registerDueScanner(scanner)

    clock.advanceTo(context, '2026-08-24T09:00:00+08:00')
    expect(scanner.scans).toHaveLength(0)

    clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    clock.advanceTo(context, '2026-08-26T09:00:00+08:00')

    expect(scanner.scans).toEqual([
      {
        businessTime: '2026-08-25T09:00:00+08:00',
        clockRevision: 2,
        context,
        mode: 'virtual',
      },
      {
        businessTime: '2026-08-26T09:00:00+08:00',
        clockRevision: 3,
        context,
        mode: 'virtual',
      },
    ])

    unregister()
  })

  it('routes CommandExecutor action_trace virtual_timestamp through BusinessClock in both virtual and wall modes', () => {
    const virtualDb = createSeededClockDatabase()
    const virtualClock = createBusinessClock({ mode: 'virtual', database: virtualDb })
    virtualClock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 1,
      virtualTime: '2026-08-25T10:30:00+08:00',
      initialStateHash: 'd'.repeat(64),
    })
    const context: ActorContext = {
      actorId: 'actor-admin',
      epoch: 'epoch-1',
      roleCode: 'administrator',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'ws-clock',
    }
    const virtualCommands = new CommandExecutor(virtualDb, new FhirRepository(virtualDb), {
      businessClock: virtualClock,
      now: () => new Date('2026-08-24T00:00:00.000Z'),
    })
    virtualCommands.execute({
      context,
      dataSchema: z.object({ ok: z.literal(true) }),
      expectedVersions: {},
      idempotencyKey: 'trace-virtual-1',
      input: { step: 1 },
      operation: 'test.clock-trace',
    }, () => ({ data: { ok: true as const }, effects: [] }))

    const virtualTrace = z.object({ virtual_timestamp: z.string() }).parse(
      virtualDb.driver.prepare(
        'SELECT virtual_timestamp FROM action_trace WHERE workspace_id = ? AND epoch = ?',
      ).get('ws-clock', 'epoch-1'),
    )
    expect(virtualTrace.virtual_timestamp).toBe('2026-08-25T10:30:00+08:00')

    // In wall mode, action_trace records the injected wall timestamp even without scenario_epoch_state.
    const wallDb = createSeededClockDatabase()
    const wallClock = createBusinessClock({
      mode: 'wall',
      now: () => new Date('2026-09-01T14:20:00.000Z'),
      tickIntervalMs: 60_000,
    })
    const wallCommands = new CommandExecutor(wallDb, new FhirRepository(wallDb), {
      businessClock: wallClock,
      now: () => new Date('2026-08-24T00:00:00.000Z'),
    })
    wallCommands.execute({
      context,
      dataSchema: z.object({ ok: z.literal(true) }),
      expectedVersions: {},
      idempotencyKey: 'trace-wall-1',
      input: { step: 2 },
      operation: 'test.clock-trace',
    }, () => ({ data: { ok: true as const }, effects: [] }))

    const wallTrace = z.object({ virtual_timestamp: z.string() }).parse(
      wallDb.driver.prepare(
        'SELECT virtual_timestamp FROM action_trace WHERE workspace_id = ? AND epoch = ?',
      ).get('ws-clock', 'epoch-1'),
    )
    expect(wallTrace.virtual_timestamp).toBe('2026-09-01T14:20:00.000Z')
  })

  it('preserves canonicalStateHash determinism across fresh, upgraded, and backup/restore paths when using BusinessClock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-clock-hash-'))
    tempDirs.push(dir)
    const freshPath = join(dir, 'fresh.sqlite')
    const upgradedPath = join(dir, 'upgraded.sqlite')
    const backupPath = join(dir, 'backup.sqlite')
    const legacyMigrationDir = join(dir, 'pre-latest-migrations')
    mkdirSync(legacyMigrationDir)

    const drizzleDir = join(process.cwd(), 'drizzle')
    const allMigrations = readdirSync(drizzleDir)
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file))
      .toSorted()
    const preLatestMigrations = allMigrations.slice(0, -1)
    for (const file of preLatestMigrations) {
      copyFileSync(join(drizzleDir, file), join(legacyMigrationDir, file))
    }

    const fixedTimestamp = '2026-08-24T09:00:00+08:00'
    const seedDeterministicWorkspace = (db: ClinMeshDatabase): void => {
      db.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000706' WHERE singleton = 1",
      ).run()
      db.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
        VALUES ('ws-clock', '时钟哈希空间', 'epoch-1', ?)
      `).run(fixedTimestamp)
      db.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
        VALUES ('ws-clock', 'epoch-1', 'active', 'clock-test-scenario', ?, ?)
      `).run(fixedTimestamp, fixedTimestamp)
      db.driver.prepare(`
        INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
        VALUES ('ws-clock', 'epoch-1', 'scenario-run-1', 'clock-test-scenario', 'active', ?)
      `).run(fixedTimestamp)
      db.driver.prepare(`
        INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
        VALUES ('ws-clock', 'epoch-1', 0, ?)
      `).run('0'.repeat(64))
      db.driver.prepare(`
        INSERT INTO scenario_definition (scenario_id, version, kind, schema_version, clinical_review_json)
        VALUES ('clock-test-scenario', '1.0.0', 'candidate', '3', NULL)
      `).run()
      const clock = createBusinessClock({ mode: 'virtual', database: db })
      clock.state.seedEpochState({
        workspaceId: 'ws-clock',
        epoch: 'epoch-1',
        scenarioRunId: 'scenario-run-1',
        scenarioId: 'clock-test-scenario',
        deterministicSeed: 99,
        virtualTime: fixedTimestamp,
        initialStateHash: 'e'.repeat(64),
      })
      clock.advanceTo(
        { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' },
        '2026-08-25T09:00:00+08:00',
      )
    }

    // Path 1: Fresh database
    const freshDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: freshPath })
    openDatabases.push(freshDb)
    applyMigrations(freshDb)
    seedDeterministicWorkspace(freshDb)
    const freshHash = canonicalStateHash(freshDb)

    // Path 2: Legacy database upgraded to latest migrations
    const upgradedDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: upgradedPath })
    openDatabases.push(upgradedDb)
    applyMigrations(upgradedDb, legacyMigrationDir)
    seedDeterministicWorkspace(upgradedDb)
    applyMigrations(upgradedDb)
    expect(canonicalStateHash(upgradedDb)).toBe(freshHash)

    // Path 3: Backup & restore
    freshDb.driver.exec(`VACUUM INTO '${backupPath.replaceAll('\'', '\'\'')}'`)
    const restoredDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: backupPath })
    openDatabases.push(restoredDb)
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
  })
})
