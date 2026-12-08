import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  BusinessClockError,
  CommandExecutor,
  FhirRepository,
  SqliteUnitOfWork,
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
import { WorkflowService } from '../src/composition/workflow-service.ts'
import { provisionWorkspaceDiagnosticSystemActors } from '../src/modules/identity/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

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
const openRuntimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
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

afterEach(async () => {
  while (openRuntimes.length > 0) {
    const runtime = openRuntimes.pop()!
    await runtime.close()
  }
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

    const drizzleDir = fileURLToPath(new URL('../drizzle', import.meta.url))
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
    provisionWorkspaceDiagnosticSystemActors(freshDb, { workspaceId: 'ws-clock' })
    const freshHash = canonicalStateHash(freshDb)

    // Path 2: Legacy database upgraded to latest migrations
    const upgradedDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: upgradedPath })
    openDatabases.push(upgradedDb)
    applyMigrations(upgradedDb, legacyMigrationDir)
    seedDeterministicWorkspace(upgradedDb)
    if (preLatestMigrations.includes('0134_diagnostic-system-actors.sql')) {
      provisionWorkspaceDiagnosticSystemActors(upgradedDb, { workspaceId: 'ws-clock' })
    }
    applyMigrations(upgradedDb)
    expect(canonicalStateHash(upgradedDb)).toBe(freshHash)

    // Path 3: Backup & restore
    freshDb.driver.exec(`VACUUM INTO '${backupPath.replaceAll('\'', '\'\'')}'`)
    const restoredDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: backupPath })
    openDatabases.push(restoredDb)
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
  })
})

describe('BusinessClock transaction safety, post-commit deferral, and runtime E2E', () => {
  it('suppresses ticks and preserves DueScanner watermark on CommandExecutor rollback, then delivers cleanly on commit with post-commit error isolation', () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', database })
    const commands = new CommandExecutor(database, new FhirRepository(database), {
      businessClock: clock,
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })
    const context: ActorContext = {
      actorId: 'actor-admin',
      epoch: 'epoch-1',
      roleCode: 'administrator',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'ws-clock',
    }
    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 11,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'f'.repeat(64),
    })

    // VirtualBusinessClock.state narrows public surface and hides updateVirtualTime.
    expect('updateVirtualTime' in clock.state).toBe(false)

    const ticks: BusinessClockTickEvent[] = []
    const scanner = new RecordingDueScanner('rollback-guard-scanner')
    const failingScanner = new RecordingDueScanner('failing-post-commit-scanner')
    const afterFailureTicks: number[] = []

    clock.onTick(event => ticks.push(event))
    clock.registerDueScanner(failingScanner)
    clock.registerDueScanner(scanner)
    clock.onTick(event => afterFailureTicks.push(event.revision))

    // 1. Command advances the clock then throws -> transaction rolls back; zero ticks & clean watermark.
    expect(() => commands.execute({
      context,
      dataSchema: z.object({ revision: z.number() }),
      expectedVersions: {},
      idempotencyKey: 'advance-rollback-1',
      input: { step: 'rollback' },
      operation: 'test.advance-rollback',
    }, () => {
      clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
      throw new Error('abort after advanceTo')
    })).toThrow('abort after advanceTo')

    expect(clock.now(context)).toBe('2026-08-24T09:00:00+08:00')
    expect(clock.revision(context)).toBe(1)
    expect(ticks).toHaveLength(0)
    expect(scanner.scans).toHaveLength(0)

    // 2. Subsequent committed advance to revision 2 fires post-commit ticks.
    //    Even if failingScanner throws post-commit, the command succeeds, scanner & afterFailureTicks still run,
    //    and failingScanner's watermark is NOT advanced.
    failingScanner.failNextWith(new Error('transient post-commit scanner error'))
    const committed = commands.execute({
      context,
      dataSchema: z.object({ revision: z.number() }),
      expectedVersions: {},
      idempotencyKey: 'advance-commit-1',
      input: { step: 'commit' },
      operation: 'test.advance-commit',
    }, () => {
      const advanced = clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
      // Deferred until COMMIT: no listener has been invoked yet inside the handler.
      expect(ticks).toHaveLength(0)
      expect(scanner.scans).toHaveLength(0)
      return { data: { revision: advanced.clockRevision }, effects: [] }
    })

    expect(committed.data.revision).toBe(2)
    expect(ticks).toEqual([{
      mode: 'virtual',
      context,
      now: '2026-08-25T09:00:00+08:00',
      revision: 2,
      previousNow: '2026-08-24T09:00:00+08:00',
    }])
    expect(scanner.scans).toEqual([{
      businessTime: '2026-08-25T09:00:00+08:00',
      clockRevision: 2,
      context,
      mode: 'virtual',
    }])
    expect(afterFailureTicks).toEqual([2])
    expect(failingScanner.scans).toHaveLength(0)

    // 3. Next advance to revision 3 invokes failingScanner (watermark stayed un-advanced).
    clock.advanceTo(context, '2026-08-26T09:00:00+08:00')
    expect(failingScanner.scans).toEqual([{
      businessTime: '2026-08-26T09:00:00+08:00',
      clockRevision: 3,
      context,
      mode: 'virtual',
    }])
  })

  it('defers ticks across SqliteUnitOfWork outer transactions and nested SAVEPOINT rollbacks without phantom ticks', () => {
    // Also verifies lazy statement caching works when clock is created BEFORE applyMigrations.
    const database = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
    openDatabases.push(database)
    const clock = createBusinessClock({ mode: 'virtual', database })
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
      workspaceName: '工作单元时钟空间',
    })
    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 12,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: '1'.repeat(64),
    })

    const uow = new SqliteUnitOfWork({ database, businessClock: clock })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    const scanner = new RecordingDueScanner('uow-scanner')
    const inTransactionAtTick: boolean[] = []
    clock.onTick(() => inTransactionAtTick.push(uow.inTransaction()))
    clock.registerDueScanner(scanner)

    // 1. Outer transaction rollback -> discarded.
    expect(() => uow.runInTransaction(() => {
      clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
      throw new Error('outer rollback')
    })).toThrow('outer rollback')
    expect(clock.revision(context)).toBe(1)
    expect(scanner.scans).toHaveLength(0)

    // 2. Nested SAVEPOINT rolls back while outer commits -> zero phantom ticks.
    uow.runInTransaction(() => {
      expect(() => uow.runInTransaction(() => {
        clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
        throw new Error('inner savepoint rollback')
      })).toThrow('inner savepoint rollback')
    })
    expect(clock.revision(context)).toBe(1)
    expect(scanner.scans).toHaveLength(0)

    // 3. Nested SAVEPOINT releases, then outer rolls back -> still zero phantom ticks.
    expect(() => uow.runInTransaction(() => {
      uow.runInTransaction(() => {
        clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
      })
      expect(scanner.scans).toHaveLength(0)
      throw new Error('outer fails after savepoint release')
    })).toThrow('outer fails after savepoint release')
    expect(clock.revision(context)).toBe(1)
    expect(scanner.scans).toHaveLength(0)

    // 4. Nested SAVEPOINT releases and outer commits -> flushes synchronously AFTER commit.
    uow.runInTransaction(() => {
      uow.runInTransaction(() => {
        clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
      })
      expect(scanner.scans).toHaveLength(0)
    })
    expect(clock.revision(context)).toBe(2)
    expect(inTransactionAtTick).toEqual([false])
    expect(scanner.scans).toEqual([{
      businessTime: '2026-08-25T09:00:00+08:00',
      clockRevision: 2,
      context,
      mode: 'virtual',
    }])
  })

  it('allows a DueScanner to execute CommandExecutor.execute() post-commit during standalone and CommandExecutor-wrapped advanceTo without nested-transaction errors or reentrancy', () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', database })
    const commands = new CommandExecutor(database, new FhirRepository(database), {
      businessClock: clock,
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })
    const context: ActorContext = {
      actorId: 'actor-admin',
      epoch: 'epoch-1',
      roleCode: 'administrator',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'ws-clock',
    }
    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 13,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: '2'.repeat(64),
    })

    const executedRevisions: number[] = []
    const scanner: DueScanner = {
      id: 'command-executing-scanner',
      scanDue(input) {
        expect(database.driver.inTransaction).toBe(false)
        executedRevisions.push(input.clockRevision)
        commands.execute({
          context,
          dataSchema: z.object({ scannedAt: z.string(), rev: z.number() }),
          expectedVersions: {},
          idempotencyKey: `due-scan-rev-${input.clockRevision}`,
          input: { rev: input.clockRevision },
          operation: 'test.due-scan-command',
        }, () => ({
          data: { scannedAt: input.businessTime, rev: input.clockRevision },
          effects: [],
        }))
      },
    }
    clock.registerDueScanner(scanner)

    // 1. Standalone clock.advanceTo() commits its own transaction before notifying scanner.
    clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    expect(executedRevisions).toEqual([2])

    // 2. CommandExecutor-wrapped advanceTo() defers scanner until outer COMMIT so inner CommandExecutor.execute() succeeds.
    commands.execute({
      context,
      dataSchema: z.object({ rev: z.number() }),
      expectedVersions: {},
      idempotencyKey: 'outer-advance-cmd',
      input: { target: '2026-08-26T09:00:00+08:00' },
      operation: 'test.outer-advance',
    }, () => {
      const advanced = clock.advanceTo(context, '2026-08-26T09:00:00+08:00')
      return { data: { rev: advanced.clockRevision }, effects: [] }
    })
    expect(executedRevisions).toEqual([2, 3])

    const receiptCount = z.object({ count: z.number() }).parse(
      database.driver.prepare(
        "SELECT COUNT(*) AS count FROM command_receipt WHERE operation = 'test.due-scan-command' AND status = 'completed'",
      ).get(),
    ).count
    expect(receiptCount).toBe(2)

    // 3. Same-scope reentrancy guard prevents recursive scanDue when scanner triggers another tick.
    const reentrantWall = createBusinessClock({
      mode: 'wall',
      now: () => new Date('2026-08-25T09:00:00.000Z'),
      tickIntervalMs: 60_000,
    })
    let calls = 0
    reentrantWall.registerDueScanner({
      id: 'reentrant-guard-scanner',
      scanDue(input) {
        calls += 1
        if (calls === 1) {
          reentrantWall.triggerTick(input.context)
        }
      },
    })
    reentrantWall.triggerTick({ workspaceId: 'ws-re', epoch: 'epoch-1' })
    expect(calls).toBe(1)
  })

  it('delivers post-commit tick with previousNow and incremented clockRevision on HTTP advance-time through runtime.workflow.businessClock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-clock-e2e-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    openRuntimes.push(runtime)

    const signIn = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(signIn.status).toBe(200)
    const cookie = signIn.headers.get('set-cookie')?.split(';', 1)[0] ?? ''

    const currentRes = await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie },
      method: 'GET',
    })
    expect(currentRes.status).toBe(200)
    const initialScenario = z.object({
      epoch: z.string(),
      scenarioRunId: z.string(),
      virtualTime: z.string(),
      workspaceId: z.string(),
    }).parse(await currentRes.json())

    const scanner = new RecordingDueScanner('runtime-e2e-due-scanner')
    const observedEvents: Array<{ readonly event: BusinessClockTickEvent; readonly inTx: boolean }> = []
    runtime.workflow.businessClock.onTick((event) => {
      observedEvents.push({ event, inTx: runtime.database.driver.inTransaction })
    })
    runtime.workflow.businessClock.registerDueScanner(scanner)

    const targetIso = '2026-08-25T09:00:00+08:00'
    const advanceRes = await runtime.app.request(
      `/api/sim/v1/scenario-runs/${initialScenario.scenarioRunId}/actions/advance-time`,
      {
        body: JSON.stringify({
          input: {
            expectedVirtualTime: initialScenario.virtualTime,
            targetVirtualTime: targetIso,
          },
        }),
        headers: {
          'content-type': 'application/json',
          cookie,
          'idempotency-key': `clock-e2e-${randomUUID()}`,
          origin: 'http://localhost',
        },
        method: 'POST',
      },
    )
    expect(advanceRes.status).toBe(200)
    const advanceBody = z.object({
      data: z.object({
        clockRevision: z.number(),
        virtualTime: z.string(),
      }),
    }).parse(await advanceRes.json())
    expect(advanceBody.data.clockRevision).toBe(2)

    expect(observedEvents).toHaveLength(1)
    expect(observedEvents[0]!.inTx).toBe(false)
    expect(observedEvents[0]!.event).toEqual({
      mode: 'virtual',
      context: {
        workspaceId: initialScenario.workspaceId,
        epoch: initialScenario.epoch,
        scenarioRunId: initialScenario.scenarioRunId,
      },
      now: advanceBody.data.virtualTime,
      revision: 2,
      previousNow: initialScenario.virtualTime,
    })
    expect(scanner.scans).toEqual([{
      businessTime: advanceBody.data.virtualTime,
      clockRevision: 2,
      context: {
        workspaceId: initialScenario.workspaceId,
        epoch: initialScenario.epoch,
        scenarioRunId: initialScenario.scenarioRunId,
      },
      mode: 'virtual',
    }])
  })

  it('preserves WallBusinessClock previousNow across transient scanner failure retries and skips listeners unsubscribed mid-notify', () => {
    let injectedMs = Date.parse('2026-08-25T09:00:00.000Z')
    const wallClock = createBusinessClock({
      mode: 'wall',
      now: () => new Date(injectedMs),
      tickIntervalMs: 60_000,
    })
    const context = { workspaceId: 'ws-wall', epoch: 'epoch-1' }

    const scanner = new RecordingDueScanner('wall-retry-scanner')
    const seenPreviousNow: Array<string | undefined> = []
    wallClock.onTick(event => seenPreviousNow.push(event.previousNow))
    wallClock.registerDueScanner(scanner)

    // 1. Successful first tick establishes lastTickNow = 09:00:00Z.
    wallClock.triggerTick(context)
    expect(seenPreviousNow).toEqual([undefined])

    // 2. Next bucket fails inside scanner -> #lastTickNowByScope must NOT advance to 09:01:05Z.
    injectedMs = Date.parse('2026-08-25T09:01:05.000Z')
    scanner.failNextWith(new Error('transient wall scan error'))
    expect(() => wallClock.triggerTick(context)).toThrow('transient wall scan error')

    // 3. Retry at 09:01:20Z still sees previousNow = 09:00:00Z (last successful tick!).
    injectedMs = Date.parse('2026-08-25T09:01:20.000Z')
    const retried = wallClock.triggerTick(context)
    expect(retried.previousNow).toBe('2026-08-25T09:00:00.000Z')
    expect(seenPreviousNow).toEqual([
      undefined,
      '2026-08-25T09:00:00.000Z',
      '2026-08-25T09:00:00.000Z',
    ])

    // 4. Subsequent tick sees 09:01:20Z as previousNow.
    injectedMs = Date.parse('2026-08-25T09:02:00.000Z')
    const next = wallClock.triggerTick(context)
    expect(next.previousNow).toBe('2026-08-25T09:01:20.000Z')

    // 5. Mid-notify unsubscribe skips listener B immediately within the same tick.
    const midClock = createBusinessClock({
      mode: 'wall',
      now: () => new Date('2026-08-25T10:00:00.000Z'),
      tickIntervalMs: 60_000,
    })
    const invoked: string[] = []
    let unsubscribeB: (() => void) | undefined
    midClock.onTick(() => {
      invoked.push('A')
      unsubscribeB?.()
    })
    unsubscribeB = midClock.onTick(() => {
      invoked.push('B')
    })
    midClock.onTick(() => {
      invoked.push('C')
    })
    midClock.triggerTick(context)
    expect(invoked).toEqual(['A', 'C'])
  })

  it('reuses CommandExecutor.businessClock by default in standalone WorkflowService and SqliteUnitOfWork assembly', () => {
    const db = createSeededClockDatabase()
    const fhir = new FhirRepository(db)
    const commands = new CommandExecutor(db, fhir)
    const uow = new SqliteUnitOfWork({ database: db, fhir, commands })
    const workflow = new WorkflowService(db, fhir, commands, { tokenSecret: 'clock-share-test-secret' })

    expect(uow.businessClock).toBe(commands.businessClock)
    expect(workflow.businessClock).toBe(commands.businessClock)

    const clockContext = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    const actor: ActorContext = {
      actorId: 'actor-admin',
      epoch: 'epoch-1',
      roleCode: 'administrator',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'ws-clock',
    }
    const clock = createBusinessClock({ mode: 'virtual', database: db })
    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 29,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'b'.repeat(64),
    })

    const scanner = new RecordingDueScanner('default-shared-clock-scanner')
    const observedInTx: boolean[] = []
    workflow.businessClock.onTick(() => {
      observedInTx.push(db.driver.inTransaction)
    })
    workflow.businessClock.registerDueScanner(scanner)

    // Rollback inside commands.execute must discard workflow.businessClock ticks cleanly.
    expect(() => commands.execute({
      context: actor,
      dataSchema: z.object({ clockRevision: z.number() }),
      expectedVersions: {},
      idempotencyKey: 'shared-clock-rollback-1',
      input: { target: '2026-08-25T10:00:00.000Z' },
      operation: 'scenario.advance-time',
    }, () => {
      workflow.businessClock.advanceTo(clockContext, '2026-08-25T10:00:00.000Z')
      throw new Error('force rollback')
    })).toThrow('force rollback')
    expect(observedInTx).toEqual([])
    expect(scanner.scans).toEqual([])

    // Committed command delivers post-commit tick on the shared clock outside any SQLite transaction.
    commands.execute({
      context: actor,
      dataSchema: z.object({ clockRevision: z.number() }),
      expectedVersions: {},
      idempotencyKey: 'shared-clock-commit-1',
      input: { target: '2026-08-25T10:00:00.000Z' },
      operation: 'scenario.advance-time',
    }, () => {
      const advanced = workflow.businessClock.advanceTo(clockContext, '2026-08-25T10:00:00.000Z')
      return { data: { clockRevision: advanced.clockRevision }, effects: [] }
    })
    expect(observedInTx).toEqual([false])
    expect(scanner.scans).toHaveLength(1)
    expect(scanner.scans[0]!.clockRevision).toBe(2)
  })

  it('rejects advanceTo inside unmanaged ambient SQLite transactions (including nested savepoints) and drains higher-revision reentrant DueScanner ticks', () => {
    const db = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', database: db })
    const uow = new SqliteUnitOfWork({ database: db, businessClock: clock })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 31,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'c'.repeat(64),
    })

    const ambientTicks: number[] = []
    clock.onTick(event => ambientTicks.push(event.revision))

    // 1. Direct ambient BEGIN IMMEDIATE transaction rejects advanceTo without DB mutation or tick emission.
    db.driver.exec('BEGIN IMMEDIATE')
    try {
      expectBusinessClockErrorCode(
        () => clock.advanceTo(context, '2026-08-25T09:00:00+08:00'),
        'UNMANAGED_CLOCK_TRANSACTION',
      )
      // Nested uow.runInTransaction inside an ambient raw transaction must also reject rather than flushing on RELEASE SAVEPOINT.
      expectBusinessClockErrorCode(
        () => uow.runInTransaction(() => clock.advanceTo(context, '2026-08-25T09:00:00+08:00')),
        'UNMANAGED_CLOCK_TRANSACTION',
      )
    } finally {
      db.driver.exec('ROLLBACK')
    }
    expect(clock.revision(context)).toBe(1)
    expect(ambientTicks).toEqual([])

    // 2. Reentrant higher-revision advance during scanDue is queued and drained iteratively after the current scan finishes.
    const scannedRevisions: number[] = []
    clock.registerDueScanner({
      id: 'reentrant-higher-revision-scanner',
      scanDue(input) {
        scannedRevisions.push(input.clockRevision)
        if (input.clockRevision === 2) {
          clock.advanceTo(context, '2026-08-26T09:00:00+08:00')
        }
      },
    })
    clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    expect(clock.revision(context)).toBe(3)
    expect(scannedRevisions).toEqual([2, 3])
  })

  it('isolates post-commit onTick/DueScanner errors in SqliteUnitOfWork.runInTransaction and drains queued higher-revision ticks when scanDue throws', () => {
    const db = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', database: db })
    const uow = new SqliteUnitOfWork({ database: db, businessClock: clock })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    clock.state.seedEpochState({
      workspaceId: 'ws-clock',
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 37,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'd'.repeat(64),
    })

    // 1. SqliteUnitOfWork top-level commit isolates post-commit listener & scanner errors (never turns committed tx into caller failure).
    const subsequentRevisions: number[] = []
    const failingUowScanner = new RecordingDueScanner('uow-failing-scanner')
    failingUowScanner.failNextWith(new Error('uow post-commit scanner threw'))
    const unsubThrowingListener = clock.onTick(() => {
      throw new Error('uow post-commit raw listener threw')
    })
    const unsubFailingScanner = clock.registerDueScanner(failingUowScanner)
    const unsubObserver = clock.onTick((event) => {
      subsequentRevisions.push(event.revision)
    })

    const txResult = uow.runInTransaction(() => {
      const advanced = clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
      return advanced.clockRevision
    })
    expect(txResult).toBe(2)
    expect(clock.revision(context)).toBe(2)
    expect(subsequentRevisions).toEqual([2])
    expect(failingUowScanner.scans).toHaveLength(0)

    unsubThrowingListener()
    unsubFailingScanner()
    unsubObserver()

    // 2. When DueScanner.scanDue throws AFTER a reentrant higher-revision tick was queued,
    //    the queued higher-revision tick MUST still be delivered (never wiped in finally).
    const deliveredRevisions: number[] = []
    const unsubReentrantFail = clock.registerDueScanner({
      id: 'reentrant-throw-preserves-pending-scanner',
      scanDue(input) {
        deliveredRevisions.push(input.clockRevision)
        if (input.clockRevision === 3) {
          clock.advanceTo(context, '2026-08-27T09:00:00+08:00') // queues revision 4 while rev 3 is in-flight
          throw new Error('scanDue rev 3 failed after advancing to rev 4')
        }
      },
    })

    expect(() => clock.advanceTo(context, '2026-08-26T09:00:00+08:00'))
      .toThrow('scanDue rev 3 failed after advancing to rev 4')
    expect(clock.revision(context)).toBe(4)
    expect(deliveredRevisions).toEqual([3, 4])

    // Also verify post-commit isolated UoW path delivers both rev 5 (throws) and reentrant rev 6 cleanly without throwing to caller.
    const isolatedDelivered: number[] = []
    const unsubIsolatedReentrant = clock.registerDueScanner({
      id: 'uow-reentrant-throw-preserves-pending-scanner',
      scanDue(input) {
        isolatedDelivered.push(input.clockRevision)
        if (input.clockRevision === 5) {
          clock.advanceTo(context, '2026-08-29T09:00:00+08:00') // queues revision 6
          throw new Error('uow scanDue rev 5 failed after advancing to rev 6')
        }
      },
    })
    const uowRes = uow.runInTransaction(() => clock.advanceTo(context, '2026-08-28T09:00:00+08:00').clockRevision)
    expect(uowRes).toBe(5)
    expect(clock.revision(context)).toBe(6)
    expect(isolatedDelivered).toEqual([5, 6])

    unsubReentrantFail()
    unsubIsolatedReentrant()
  })
})
