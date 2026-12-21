import { caseSimulationModule } from '../src/modules/case-simulation/index.ts'
import { calibrateSandboxClocks } from '../src/kernel/clock-calibration.ts'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  BusinessClockError,
  ClinMeshMetricsRegistry,
  CommandExecutor,
  DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS,
  FhirRepository,
  ModuleHost,
  OptionalModuleLoader,
  SqliteUnitOfWork,
  WorkspaceRepository,
  applyMigrations,
  canonicalStateHash,
  createBusinessClock,
  getPresetDefaultEnabledModuleIds,
  openClinMeshDatabase,
  type ActorContext,
  type BusinessClockErrorCode,
  type BusinessClockTickEvent,
  type ClinMeshDatabase,
  type DueWorkInput,
  type DueWorkItem,
  type DueWorkQuery,
  type DueWorkScanner,
} from '../src/kernel/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { provisionWorkspaceDiagnosticSystemActors } from '../src/modules/identity/index.ts'
import { createClinMeshRuntime, type ClinMeshSliceRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

class RecordingDueScanner implements DueWorkScanner<never> {
  readonly id: string
  readonly scans: DueWorkInput[] = []
  #failNextError: Error | undefined

  constructor(id: string) {
    this.id = id
  }

  failNextWith(error: Error): void {
    this.#failNextError = error
  }

  listDue({ businessTime, clockRevision, context, mode }: DueWorkQuery): { items: [] } {
    if (this.#failNextError !== undefined) {
      const error = this.#failNextError
      this.#failNextError = undefined
      throw error
    }
    this.scans.push({ businessTime, clockRevision, context, mode })
    return { items: [] }
  }

  async handle(): Promise<void> {}
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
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
const openRuntimes: Array<Pick<ClinMeshSliceRuntime, 'close'>> = []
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
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('pumps every live workspace on the wall-clock interval and stops on runtime close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-wall-clock-'))
  tempDirs.push(dir)
  const databasePath = join(dir, 'live.sqlite')
  const initial = await initializeLiveWorld({
    databasePath,
    adminEmail: 'admin@clock.example',
    adminDisplayName: '测试管理员',
    adminPassword: 'Clock-Test-Password-2026!',
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
  })

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const intervals = vi.spyOn(globalThis, 'setInterval')
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  let wallTime = Date.parse('2026-08-25T09:00:00.000Z')
  const runtime = await createClinMeshRuntime({
    assembly: { preset: 'p-01', enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'p-01' }) },
    authBaseUrl: 'http://localhost',
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath,
    dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    migrationMode: 'verify',
    now: () => new Date(wallTime),
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    skipStartupExamVerification: true,
    trustedOrigins: ['http://localhost'],
  })
  openRuntimes.push(runtime)
  const scanner = new RecordingDueScanner('live-pump-scanner')
  runtime.businessClock.registerDueScanner(scanner)
  const initialContext = {
    workspaceId: initial.workspaceId,
    epoch: initial.epoch,
    scenarioRunId: initial.scenarioRunId,
  }

  const [pump] = intervals.mock.results.filter((_, index) =>
    intervals.mock.calls[index]?.[1] === DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS,
  )
  expect(pump?.value?.hasRef()).toBe(false)
  vi.advanceTimersByTime(DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS - 1)
  expect(scanner.scans).toEqual([])
  wallTime += DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS
  vi.advanceTimersByTime(1)
  await runtime.businessClock.waitForDueWork(initialContext)
  expect(scanner.scans.map(scan => [scan.context, scan.businessTime])).toEqual([
    [initialContext, '2026-08-25T09:01:00.000Z'],
  ])

  const workspaces = new WorkspaceRepository(runtime.database)
  const subsequent = { workspaceId: 'workspace-live-new', epoch: 'new-epoch', scenarioRunId: 'new-run' }
  const sandbox = { workspaceId: 'sandbox-only', epoch: 'sandbox-epoch', scenarioRunId: 'sandbox-run' }
  workspaces.install({ ...subsequent, workspaceName: '新工作区', scenarioId: initial.scenarioId, worldMode: 'live' })
  workspaces.install({ ...sandbox, workspaceName: '仿真工作区', scenarioId: initial.scenarioId, worldMode: 'sandbox' })
  const unsubscribe = runtime.businessClock.onTick(({ context }) => {
    if (context.workspaceId === initial.workspaceId) throw new Error('synthetic tick failure')
  })
  wallTime += DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS
  vi.advanceTimersByTime(DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS)
  await Promise.all([initialContext, subsequent, sandbox].map(context => runtime.businessClock.waitForDueWork(context)))
  expect(scanner.scans.slice(1).map(scan => scan.context)).toEqual([initialContext, subsequent])
  expect(errors).toHaveBeenCalledWith(expect.stringContaining('"scope":"business-clock-pump"'))
  unsubscribe()

  wallTime += DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS
  vi.advanceTimersByTime(DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS)
  await Promise.all([initialContext, subsequent].map(context => runtime.businessClock.waitForDueWork(context)))
  expect(scanner.scans.slice(3).map(scan => scan.context)).toEqual([initialContext, subsequent])

  await runtime.close()
  wallTime += DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS
  vi.advanceTimersByTime(DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS)
  expect(scanner.scans).toHaveLength(5)
  expect(errors).toHaveBeenCalledTimes(1)
})

describe('BusinessClock (virtual mode)', () => {
  it('SYS-02 同一版本自然跨天也会扫描，快进后继续按毫秒走时', async () => {
    let wall = Date.parse('2027-01-01T00:00:00Z')
    const clock = createBusinessClock({ mode: 'virtual', database: createSeededClockDatabase(), now: () => new Date(wall) })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    clock.state.seedEpochState({ ...context, scenarioId: 'clock-test-scenario', deterministicSeed: 42,
      virtualTime: '2026-12-31T23:59:59.999Z', initialStateHash: 'a'.repeat(64) })
    const scanner = new RecordingDueScanner('calendar')
    clock.registerDueScanner(scanner)
    wall += 1
    expect(clock.now(context)).toBe('2027-01-01T00:00:00.000Z')
    clock.triggerTick(context)
    await clock.waitForDueWork(context)
    wall += 60000
    clock.triggerTick(context)
    await clock.waitForDueWork(context)
    expect(scanner.scans.map(scan => scan.businessTime)).toEqual(['2027-01-01T00:00:00.000Z', '2027-01-01T00:01:00.000Z'])
    clock.advanceTo(context, '2027-01-02T01:00:00.123Z')
    wall += 2
    expect(clock.now(context)).toBe('2027-01-02T01:00:00.125Z')
    wall -= 60_000
    expect(clock.now(context)).toBe('2027-01-02T01:00:00.125Z')
    expect(() => clock.advanceTo(context, '2027-01-02T01:00:00.124Z')).toThrow(BusinessClockError)
    wall += 60_001
    expect(clock.now(context)).toBe('2027-01-02T01:00:00.126Z')
    await clock.closeDueWork()
  })

  it('seeds, queries, and reads epoch clock state, now, tryNow, and revision from scenario_epoch_state', () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })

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
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })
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
      previousVirtualTime: '2026-08-24T09:00:00+08:00',
      clockRevision: 1,
      changed: false,
    })
    expect(clock.revision(context)).toBe(1)
    expect(received).toHaveLength(0)

    // Forward advance: increments revision 1 -> 2 and triggers onTick synchronously.
    const firstAdvance = clock.advanceTo(context, '2026-08-24T12:00:00+08:00')
    expect(firstAdvance).toEqual({
      virtualTime: '2026-08-24T12:00:00+08:00',
      previousVirtualTime: '2026-08-24T01:00:00.000Z',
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
      previousVirtualTime: '2026-08-24T12:00:00+08:00',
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

  it('returns transaction-sampled previousVirtualTime so callers avoid cross-minute double-sampling', () => {
    let wallMs = Date.parse('2026-12-21T04:13:59.999Z')
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(wallMs), database })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    clock.state.seedEpochState({
      ...context,
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 9,
      virtualTime: '2026-12-21T04:13:59.999Z',
      initialStateHash: 'c'.repeat(64),
    })

    const ticks: BusinessClockTickEvent[] = []
    clock.onTick(event => ticks.push(event))

    // External read sees 04:13:59.999Z (60_001 ms before target), then wall advances 2 ms across the minute boundary.
    expect(clock.now(context)).toBe('2026-12-21T04:13:59.999Z')
    wallMs += 2
    const advanced = clock.advanceTo(context, '2026-12-21T04:15:00.000Z')
    expect(advanced).toEqual({
      virtualTime: '2026-12-21T04:15:00.000Z',
      previousVirtualTime: '2026-12-21T04:14:00.001Z',
      clockRevision: 2,
      changed: true,
    })
    expect(ticks[0]?.previousNow).toBe(advanced.previousVirtualTime)
    const elapsedMinutes = Math.ceil(
      (Date.parse(advanced.virtualTime) - Date.parse(advanced.previousVirtualTime)) / 60_000,
    )
    expect(elapsedMinutes).toBe(1)

    const noop = clock.advanceTo(context, '2026-12-21T04:15:00.000Z')
    expect(noop).toEqual({
      virtualTime: '2026-12-21T04:15:00.000Z',
      previousVirtualTime: '2026-12-21T04:15:00.000Z',
      clockRevision: 2,
      changed: false,
    })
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
  it('returns from advance before processing due work in priority order with four workers', async () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    clock.state.seedEpochState({
      ...context,
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 1,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'a'.repeat(64),
    })
    const started: string[] = []
    let inFlight = 0
    let peakInFlight = 0
    const firstFour = deferred()
    const release = deferred()
    const urgentItems: DueWorkItem<undefined>[] = Array.from({ length: 104 }, (_, index) => ({
      key: `urgent-${index + 1}`, priority: 'urgent', payload: undefined,
    }))
    const work: Array<{ id: string; items: readonly DueWorkItem<undefined>[] }> = [
      {
        id: 'routine-scanner',
        items: [
          { key: 'routine-1', priority: 'routine', payload: undefined },
          { key: 'routine-2', priority: 'routine', payload: undefined },
        ],
      },
      {
        id: 'high-scanner',
        items: [
          { key: 'high-1', priority: 'high', payload: undefined },
          { key: 'high-2', priority: 'high', payload: undefined },
        ],
      },
      {
        id: 'urgent-scanner',
        items: urgentItems,
      },
    ]
    for (const { id, items } of work) {
      clock.registerDueScanner({
        id,
        listDue({ afterCursor, limit }) {
          const start = Number(afterCursor ?? 0)
          const end = start + limit
          return {
            items: items.slice(start, end),
            ...(end < items.length ? { nextCursor: String(end) } : {}),
          }
        },
        async handle(item) {
          inFlight += 1
          peakInFlight = Math.max(peakInFlight, inFlight)
          started.push(item.key)
          if (started.length === 4) firstFour.resolve()
          await release.promise
          inFlight -= 1
        },
      })
    }
    clock.advanceTo(context, '2026-09-23T09:00:00+08:00')
    expect(started).toEqual([])
    const drained = clock.waitForDueWork(context)
    await Promise.race([firstFour.promise, drained])
    try {
      expect(started).toEqual(['urgent-1', 'urgent-2', 'urgent-3', 'urgent-4'])
    } finally {
      release.resolve()
    }
    await drained
    expect(started).toEqual([...urgentItems.map(item => item.key), 'high-1', 'high-2', 'routine-1', 'routine-2'])
    expect(peakInFlight).toBe(4)
    expect(inFlight).toBe(0)
  })

  it('rejects an entire out-of-order page and retries the same revision with sorted priorities', async () => {
    const onError = vi.fn()
    const clock = createBusinessClock({ mode: 'wall', now: () => new Date('2026-08-25T09:00:00Z'), dueWork: { onError } })
    const context = { workspaceId: 'scope', epoch: 'epoch-1' }
    const urgent = { key: 'urgent', priority: 'urgent' as const, payload: undefined }
    const high = { key: 'high', priority: 'high' as const, payload: undefined }
    const routine = { key: 'routine', priority: 'routine' as const, payload: undefined }
    let items: DueWorkItem<undefined>[] = [high, urgent]
    let nextCursor: string | undefined = 'past-malformed-page'
    const listDue = vi.fn(({ afterCursor }: DueWorkQuery) =>
      afterCursor === undefined ? { items, ...(nextCursor === undefined ? {} : { nextCursor }) } : { items: [] },
    )
    const handled: string[] = []
    clock.registerDueScanner({
      id: 'sort-order',
      listDue,
      async handle(item) { handled.push(item.key) },
    })

    clock.triggerTick(context)
    await clock.waitForDueWork(context)
    expect(onError).toHaveBeenCalledExactlyOnceWith(new Error('Due work scanner "sort-order" returned a page with out-of-order priorities'))
    expect(listDue).toHaveBeenCalledTimes(1)
    expect(handled).toEqual([])

    // A valid prefix and a lower-priority boundary must not hide a later inversion.
    items = [urgent, routine, high]
    clock.triggerTick(context)
    await clock.waitForDueWork(context)
    expect(onError).toHaveBeenCalledTimes(2)
    expect(listDue).toHaveBeenCalledTimes(2)
    expect(handled).toEqual([])

    items = [urgent, high, routine]
    nextCursor = undefined
    clock.triggerTick(context)
    await clock.waitForDueWork(context)
    expect(handled).toEqual(['urgent', 'high', 'routine'])
    expect(listDue.mock.calls.map(([query]) => query.afterCursor)).toEqual(Array(5).fill(undefined))
    expect(onError).toHaveBeenCalledTimes(2)
  })

  it('deduplicates a scope across pages and scanners, then retries failures only on the latest pending advance', async () => {
    let wallTime = Date.parse('2026-08-25T09:00:00.000Z')
    const errors: unknown[] = []
    const clock = createBusinessClock({
      mode: 'wall',
      now: () => new Date(wallTime),
      dueWork: { onError: error => errors.push(error) },
    })
    const context = { workspaceId: 'scope', epoch: 'epoch-1' }
    const started = deferred()
    const release = deferred()
    const remainingHandled = deferred()
    const failure = new Error('synthetic handler failure')
    const processed: string[] = []
    const queried: string[] = []
    const completed = new Set<string>()
    const candidates: readonly DueWorkItem<undefined>[] = [
      { key: 'retry', priority: 'urgent', payload: undefined },
      { key: 'slow', priority: 'urgent', payload: undefined },
      { key: 'remaining', priority: 'routine', payload: undefined },
    ]
    clock.registerDueScanner({
      id: 'first-scanner',
      listDue(input) {
        queried.push(input.businessTime)
        return input.afterCursor === undefined
          ? { items: candidates.slice(0, 2).filter(item => !completed.has(item.key)), nextCursor: 'second-page' }
          : { items: candidates.filter(item => !completed.has(item.key)) }
      },
      async handle(item, input) {
        processed.push(item.key)
        if (item.key === 'retry' && input.businessTime === '2026-08-25T09:00:00.000Z') throw failure
        if (item.key === 'slow') {
          started.resolve()
          await release.promise
        }
        completed.add(item.key)
        if (item.key === 'remaining') remainingHandled.resolve()
      },
    })
    clock.registerDueScanner({
      id: 'other-scanner',
      listDue: () => ({ items: candidates.slice(0, 2).filter(item => !completed.has(item.key)) }),
      async handle(item) {
        processed.push(`duplicate-${item.key}`)
      },
    })
    clock.triggerTick(context)
    const drained = clock.waitForDueWork(context)
    await Promise.race([Promise.all([started.promise, remainingHandled.promise]), drained])
    try {
      expect(processed).toEqual(['retry', 'slow', 'remaining'])
      expect(errors).toEqual([failure])
      wallTime += 60_000
      clock.triggerTick(context)
      wallTime += 60_000
      clock.triggerTick(context)
    } finally {
      release.resolve()
    }
    await drained
    expect(queried.filter((time, index) => time !== queried[index - 1])).toEqual([
      '2026-08-25T09:00:00.000Z', '2026-08-25T09:02:00.000Z',
    ])
    expect(processed).toEqual(['retry', 'slow', 'remaining', 'retry'])
    expect(completed).toEqual(new Set(['retry', 'slow', 'remaining']))
    expect(errors).toEqual([failure])
  })

  it('discards queued work and unread pages after a sandbox Epoch transition', async () => {
    const database = createSeededClockDatabase()
    const workspaces = new WorkspaceRepository(database)
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    const scenarioId = 'clock-test-scenario'
    clock.state.seedEpochState({
      ...context,
      scenarioId,
      deterministicSeed: 1,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'a'.repeat(64),
    })
    const release = deferred()
    const started = deferred()
    const queries: DueWorkQuery[] = []
    const processed: string[] = []
    clock.registerDueScanner({
      id: 'epoch-scanner',
      listDue(input) {
        queries.push(input)
        return {
          items: Array.from({ length: 8 }, (_, index) => ({
            key: String(index),
            priority: 'urgent' as const,
            payload: undefined,
          })),
          nextCursor: 'unfinished',
        }
      },
      async handle(item) {
        processed.push(item.key)
        if (processed.length === 4) started.resolve()
        await release.promise
      },
    })
    clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    const drained = clock.waitForDueWork(context)
    await Promise.race([started.promise, drained])
    try {
      const now = '2026-08-25T01:00:00.000Z'
      new SqliteUnitOfWork({ database, businessClock: clock }).runInTransaction(() => {
        workspaces.beginEpochTransition({
          workspaceId: context.workspaceId, epoch: 'epoch-2', scenarioRunId: 'scenario-run-2', scenarioId, now,
        })
        workspaces.completeEpochTransition({
          workspaceId: context.workspaceId, fromEpoch: context.epoch, fromScenarioRunId: context.scenarioRunId, toEpoch: 'epoch-2', now,
        })
      })
    } finally {
      release.resolve()
    }
    await drained
    expect(queries).toHaveLength(1)
    expect(processed).toEqual(['0', '1', '2', '3'])
    expect(clock.dueWorkBacklogCount).toBe(0)
  })

  it('frees a saturated queue on the first inactive Epoch lookup so the new Epoch can run', async () => {
    const database = createSeededClockDatabase()
    const workspaces = new WorkspaceRepository(database)
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })
    const context = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    const nextContext = { ...context, epoch: 'epoch-2', scenarioRunId: 'scenario-run-2' }
    const seed = {
      scenarioId: 'clock-test-scenario',
      deterministicSeed: 1,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'a'.repeat(64),
    }
    clock.state.seedEpochState({ ...seed, ...context })
    const epochLookups = vi.spyOn(WorkspaceRepository.prototype, 'isEpochActive')
    const metrics = new ClinMeshMetricsRegistry()
    metrics.setRuntimeCollector(() => ({ dueWorkBacklogCount: clock.dueWorkBacklogCount }))
    const releaseOne = deferred()
    const releaseOthers = deferred()
    const handled: Array<[string, number]> = []
    const items: DueWorkItem<number>[] = Array.from({ length: 300 }, (_, index) => ({
      key: String(index), priority: 'urgent', payload: index,
    }))
    const listDue = vi.fn((input: DueWorkQuery) => {
      if (input.context.epoch === nextContext.epoch) return { items: items.slice(0, 1) }
      const offset = Number(input.afterCursor ?? 0)
      const next = offset + input.limit
      return { items: items.slice(offset, next), nextCursor: String(next) }
    })
    clock.registerDueScanner({
      id: 'epoch-backlog-scanner',
      listDue,
      async handle(item, input) {
        handled.push([input.context.epoch, item.payload])
        if (input.context.epoch === context.epoch) {
          await (item.payload === 0 ? releaseOne.promise : releaseOthers.promise)
        }
      },
    })

    clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    const oldDrained = clock.waitForDueWork(context)
    try {
      await vi.waitFor(() => expect(clock.dueWorkBacklogCount).toBe(200))
      expect(metrics.renderPrometheus()).toMatch(/^clinmesh_due_work_backlog_count 200$/m)
      const now = '2026-08-25T01:00:00.000Z'
      new SqliteUnitOfWork({ database, businessClock: clock }).runInTransaction(() => {
        workspaces.beginEpochTransition({ ...nextContext, scenarioId: seed.scenarioId, now })
        workspaces.completeEpochTransition({
          workspaceId: context.workspaceId, fromEpoch: context.epoch, fromScenarioRunId: context.scenarioRunId,
          toEpoch: nextContext.epoch, now,
        })
        clock.state.seedEpochState({ ...seed, ...nextContext })
      })
      epochLookups.mockClear()
      clock.advanceTo(nextContext, '2026-08-26T09:00:00+08:00')
      const newDrained = clock.waitForDueWork(nextContext)

      releaseOne.resolve()
      await vi.waitFor(() => expect(handled).toContainEqual([nextContext.epoch, 0]))
      await newDrained
      expect(handled).toEqual([['epoch-1', 0], ['epoch-1', 1], ['epoch-1', 2], ['epoch-1', 3], ['epoch-2', 0]])
      expect(metrics.renderPrometheus()).toMatch(/^clinmesh_due_work_backlog_count 0$/m)
      expect(epochLookups.mock.calls.filter(([, epoch]) => epoch === context.epoch)).toEqual([
        [context.workspaceId, context.epoch],
      ])
      expect(listDue.mock.calls.map(([input]) => input.context.epoch)).toEqual(['epoch-1', 'epoch-1', 'epoch-1', 'epoch-2'])
    } finally {
      releaseOne.resolve()
      releaseOthers.resolve()
      await oldDrained
    }
  })

  it.each([false, true])('stops scanning and bounds the shutdown wait (stuck handler: %s)', async (stuck) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = createBusinessClock({ mode: 'wall' })
    const context = { workspaceId: 'closing-scope', epoch: 'epoch-1' }
    const release = deferred()
    const started = deferred()
    let pages = 0
    const processed: string[] = []
    clock.registerDueScanner({
      id: 'shutdown-scanner',
      listDue() {
        pages += 1
        return {
          items: Array.from({ length: 5 }, (_, index) => ({
            key: String(index),
            priority: 'urgent' as const,
            payload: undefined,
          })),
          nextCursor: 'unfinished',
        }
      },
      async handle(item) {
        processed.push(item.key)
        if (processed.length === 4) started.resolve()
        await release.promise
      },
    })
    clock.triggerTick(context)
    const drained = clock.waitForDueWork(context)
    await Promise.race([started.promise, drained])
    let closed = false
    const closing = clock.closeDueWork().then(() => { closed = true })
    try {
      await vi.advanceTimersByTimeAsync(4_999)
      expect(closed).toBe(false)
      if (stuck) {
        await vi.advanceTimersByTimeAsync(1)
      } else {
        release.resolve()
      }
      await Promise.all([closing, drained])
      expect(closed).toBe(true)
      expect(clock.dueWorkBacklogCount).toBe(0)
      expect(pages).toBe(1)
      expect(processed).toEqual(['0', '1', '2', '3'])
    } finally {
      release.resolve()
    }
  })

  it('deduplicates repeated wall-clock ticks with the same revision per workspace/epoch while isolating scopes and preserving retry on failure', async () => {
    const errors: unknown[] = []
    let injectedMs = Date.parse('2026-08-25T09:00:05.000Z')
    const wallClock = createBusinessClock({
      mode: 'wall',
      dueWork: { onError: error => errors.push(error) },
      now: () => new Date(injectedMs),
      tickIntervalMs: 60_000,
    })

    const scanner = new RecordingDueScanner('test-followup-due-scanner')
    const rawTicks: number[] = []
    wallClock.onTick(event => rawTicks.push(event.revision))
    const unregister = wallClock.registerDueScanner(scanner)

    const ctxEpoch1 = { workspaceId: 'ws-1', epoch: 'epoch-1' }
    const ctxEpoch2 = { workspaceId: 'ws-1', epoch: 'epoch-2' }

    // Ticks arriving before the first page share one scan at the newer instant.
    wallClock.triggerTick(ctxEpoch1)
    injectedMs += 1_000
    wallClock.triggerTick(ctxEpoch1)
    await wallClock.waitForDueWork(ctxEpoch1)
    expect(scanner.scans).toEqual([{
      businessTime: '2026-08-25T09:00:06.000Z',
      clockRevision: 29_794_140,
      context: ctxEpoch1,
      mode: 'wall',
    }])

    // Second tick still inside the exact same 60s bucket -> raw onTick fires, scanner is deduplicated.
    injectedMs = Date.parse('2026-08-25T09:00:48.000Z')
    wallClock.triggerTick(ctxEpoch1)
    await wallClock.waitForDueWork(ctxEpoch1)
    expect(rawTicks).toEqual([29_794_140, 29_794_140, 29_794_140])
    expect(scanner.scans).toHaveLength(1)

    // Different epoch at the same revision -> NOT suppressed by epoch-1's dedup entry.
    wallClock.triggerTick(ctxEpoch2)
    await wallClock.waitForDueWork(ctxEpoch2)
    expect(scanner.scans).toHaveLength(2)
    expect(scanner.scans[1]).toEqual({
      businessTime: '2026-08-25T09:00:48.000Z',
      clockRevision: 29_794_140,
      context: ctxEpoch2,
      mode: 'wall',
    })

    // Advance into the next bucket, simulate a transient failure -> revision must NOT be marked scanned!
    injectedMs = Date.parse('2026-08-25T09:01:02.000Z')
    const failure = new Error('transient scan failure')
    scanner.failNextWith(failure)
    wallClock.triggerTick(ctxEpoch1)
    await wallClock.waitForDueWork(ctxEpoch1)
    expect(errors).toEqual([failure])
    expect(scanner.scans).toHaveLength(2)

    // Retry within the same bucket -> succeeds now and records the scan.
    injectedMs = Date.parse('2026-08-25T09:01:20.000Z')
    wallClock.triggerTick(ctxEpoch1)
    await wallClock.waitForDueWork(ctxEpoch1)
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
    await wallClock.waitForDueWork(ctxEpoch1)
    expect(scanner.scans).toHaveLength(3)

    const reUnregister = wallClock.registerDueScanner(scanner)
    wallClock.triggerTick(ctxEpoch1)
    await wallClock.waitForDueWork(ctxEpoch1)
    expect(scanner.scans).toHaveLength(4)
    reUnregister()
  })

  it('coalesces pending virtual advances to the latest businessTime, clockRevision, and context', async () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })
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
    await clock.waitForDueWork(context)
    expect(scanner.scans).toHaveLength(0)

    clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    clock.advanceTo(context, '2026-08-26T09:00:00+08:00')
    await clock.waitForDueWork(context)

    expect(scanner.scans).toEqual([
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
    const virtualClock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database: virtualDb })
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
      const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database: db })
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
    applyMigrations(upgradedDb)
    seedDeterministicWorkspace(upgradedDb)
    if (preLatestMigrations.includes('0134_diagnostic-system-actors.sql')) {
      provisionWorkspaceDiagnosticSystemActors(upgradedDb, { workspaceId: 'ws-clock' })
    }
    expect(canonicalStateHash(upgradedDb)).toBe(freshHash)

    // Path 3: Backup & restore
    freshDb.driver.exec(`VACUUM INTO '${backupPath.replaceAll('\'', '\'\'')}'`)
    const restoredDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: backupPath })
    openDatabases.push(restoredDb)
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
  })
})

describe('BusinessClock transaction safety, post-commit deferral, and runtime E2E', () => {
  it('suppresses ticks and preserves DueScanner watermark on CommandExecutor rollback, then delivers cleanly on commit with post-commit error isolation', async () => {
    const database = createSeededClockDatabase()
    const errors: unknown[] = []
    const clock = createBusinessClock({ dueWork: { onError: error => errors.push(error) }, mode: 'virtual', now: () => new Date(0), database })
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
    await clock.waitForDueWork(context)
    expect(scanner.scans).toHaveLength(0)

    // 2. Subsequent committed advance to revision 2 fires post-commit ticks.
    //    Even if failingScanner throws post-commit, the command succeeds, scanner & afterFailureTicks still run,
    //    and failingScanner's watermark is NOT advanced.
    const failure = new Error('transient post-commit scanner error')
    failingScanner.failNextWith(failure)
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
    await clock.waitForDueWork(context)
    expect(scanner.scans).toEqual([{
      businessTime: '2026-08-25T09:00:00+08:00',
      clockRevision: 2,
      context,
      mode: 'virtual',
    }])
    expect(afterFailureTicks).toEqual([2])
    expect(failingScanner.scans).toHaveLength(0)
    expect(errors).toEqual([failure])

    // 3. Next advance to revision 3 invokes failingScanner (watermark stayed un-advanced).
    clock.advanceTo(context, '2026-08-26T09:00:00+08:00')
    await clock.waitForDueWork(context)
    expect(failingScanner.scans).toEqual([{
      businessTime: '2026-08-26T09:00:00+08:00',
      clockRevision: 3,
      context,
      mode: 'virtual',
    }])
  })

  it('defers ticks across SqliteUnitOfWork outer transactions and nested SAVEPOINT rollbacks without phantom ticks', async () => {
    // Also verifies lazy statement caching works when clock is created BEFORE applyMigrations.
    const database = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
    openDatabases.push(database)
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })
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
    await clock.waitForDueWork(context)
    expect(scanner.scans).toHaveLength(0)

    // 2. Nested SAVEPOINT rolls back while outer commits -> zero phantom ticks.
    uow.runInTransaction(() => {
      expect(() => uow.runInTransaction(() => {
        clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
        throw new Error('inner savepoint rollback')
      })).toThrow('inner savepoint rollback')
    })
    expect(clock.revision(context)).toBe(1)
    await clock.waitForDueWork(context)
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
    await clock.waitForDueWork(context)
    expect(scanner.scans).toHaveLength(0)

    // 4. Nested SAVEPOINT releases and outer commits -> emits the tick after commit and then scans.
    uow.runInTransaction(() => {
      uow.runInTransaction(() => {
        clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
      })
      expect(scanner.scans).toHaveLength(0)
    })
    expect(clock.revision(context)).toBe(2)
    expect(inTransactionAtTick).toEqual([false])
    await clock.waitForDueWork(context)
    expect(scanner.scans).toEqual([{
      businessTime: '2026-08-25T09:00:00+08:00',
      clockRevision: 2,
      context,
      mode: 'virtual',
    }])
  })

  it('allows a DueScanner to execute CommandExecutor.execute() post-commit during standalone and CommandExecutor-wrapped advanceTo without nested-transaction errors or reentrancy', async () => {
    const database = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database })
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
    const scanner: DueWorkScanner<number> = {
      id: 'command-executing-scanner',
      listDue(input) {
        expect(database.driver.inTransaction).toBe(false)
        return { items: [{ key: String(input.clockRevision), priority: 'routine', payload: input.clockRevision }] }
      },
      async handle(item, input) {
        expect(item.payload).toBe(input.clockRevision)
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
    await clock.waitForDueWork(context)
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
    await clock.waitForDueWork(context)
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
    const wallContext = { workspaceId: 'ws-re', epoch: 'epoch-1' }
    reentrantWall.registerDueScanner({
      id: 'reentrant-guard-scanner',
      listDue(input) {
        calls += 1
        if (calls === 1) {
          reentrantWall.triggerTick(input.context)
        }
        return { items: [] }
      },
      async handle() {},
    })
    reentrantWall.triggerTick(wallContext)
    await reentrantWall.waitForDueWork(wallContext)
    expect(calls).toBe(1)
  })

  it('keeps sandbox HTTP responsive while a 30-day advance drains more than ten pages of due work', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-clock-e2e-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const startedTaskNames: string[] = []
    const realStartKernelTasks = ModuleHost.prototype.startKernelTasks
    vi.spyOn(ModuleHost.prototype, 'startKernelTasks').mockImplementation(function (this: ModuleHost, tasks) {
      const list: readonly { readonly name: string }[] = tasks
      startedTaskNames.push(...list.map(task => task.name))
      return realStartKernelTasks.call(this, tasks)
    })
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      businessNow: () => new Date('2026-08-24T01:00:00Z'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    openRuntimes.push(runtime)
    expect(startedTaskNames).toContain('business-clock-pump')
    expect(startedTaskNames).toContain('patient-document-retention-timer')
    expect(intervals.mock.calls.filter(([, interval]) => interval === DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS)).toHaveLength(2)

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

    const natural = new RecordingDueScanner('natural')
    const unsubscribe = runtime.workflow.businessClock.registerDueScanner(natural)
    vi.advanceTimersByTime(2 * DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS)
    await runtime.workflow.businessClock.waitForDueWork(initialScenario)
    expect(natural.scans.map(scan => scan.businessTime)).toEqual([initialScenario.virtualTime])
    unsubscribe()
    const scanner = new RecordingDueScanner('runtime-e2e-due-scanner')
    const observedEvents: Array<{ readonly event: BusinessClockTickEvent; readonly inTx: boolean }> = []
    runtime.workflow.businessClock.onTick((event) => {
      observedEvents.push({ event, inTx: runtime.database.driver.inTransaction })
    })
    runtime.workflow.businessClock.registerDueScanner(scanner)

    const items: DueWorkItem<number>[] = Array.from({ length: 1105 }, (_, index) => ({
      key: String(index), priority: 'routine', payload: index,
    }))
    const completed: number[] = []
    const releaseFirstBatch = deferred()
    const releaseNext = deferred()
    const release = deferred()
    const queueFilled = deferred()
    const queries: DueWorkQuery[] = []
    const queuedBeforePages: number[] = []
    let peakBacklog = 0
    let pagesBeforeFirstYield: number | undefined
    runtime.workflow.businessClock.registerDueScanner({
      id: 'bulk-due-scanner',
      listDue(input) {
        queries.push(input)
        const queuedBeforePage = runtime.workflow.businessClock.dueWorkBacklogCount
        queuedBeforePages.push(queuedBeforePage)
        if (queries.length === 1) {
          setImmediate(() => { pagesBeforeFirstYield = queries.length })
        }
        setImmediate(() => {
          if (runtime.workflow.businessClock.dueWorkBacklogCount === 200) queueFilled.resolve()
        })
        const offset = Number(input.afterCursor ?? 0)
        const next = offset + input.limit
        const pageItems = items.slice(offset, next)
        // Bound the peak before synchronous worker dispatch can reduce the queue again.
        peakBacklog = Math.max(peakBacklog, queuedBeforePage + pageItems.length)
        return {
          items: pageItems,
          ...(next < items.length ? { nextCursor: String(next) } : {}),
        }
      },
      async handle(item) {
        if (item.payload < 99) await releaseFirstBatch.promise
        else if (item.payload === 99) await releaseNext.promise
        else await release.promise
        completed.push(item.payload)
      },
    })
    expect(observedEvents).toEqual([])
    expect(queries).toEqual([])

    const targetIso = new Date(Date.parse(initialScenario.virtualTime) + 30 * 24 * 60 * 60 * 1000).toISOString()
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
          'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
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
    const drained = runtime.workflow.businessClock.waitForDueWork(initialScenario)
    await Promise.race([queueFilled.promise, drained])
    try {
      const fetchedPages = queries.length
      expect(pagesBeforeFirstYield).toBe(1)
      expect(runtime.telemetry.metrics.renderPrometheus()).toMatch(/^clinmesh_due_work_backlog_count 200$/m)
      const health = await runtime.app.request('/api/health')
      expect(health.status).toBe(200)
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(queries).toHaveLength(fetchedPages)
      expect(completed).toEqual([])

      releaseFirstBatch.resolve()
      await vi.waitFor(() => expect(completed).toHaveLength(99))
      expect(runtime.telemetry.metrics.renderPrometheus()).toMatch(/^clinmesh_due_work_backlog_count 101$/m)
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(queries).toHaveLength(fetchedPages)

      releaseNext.resolve()
      await vi.waitFor(() => expect(queries).toHaveLength(fetchedPages + 1))
      expect(queuedBeforePages[fetchedPages]).toBe(100)
    } finally {
      releaseFirstBatch.resolve()
      releaseNext.resolve()
      release.resolve()
    }
    await drained
    expect(queries.length).toBeGreaterThan(10)
    expect(queries.every(query => query.limit <= 100 && query.businessTime === advanceBody.data.virtualTime)).toBe(true)
    expect(completed).toEqual(items.map(item => item.payload))
    expect(peakBacklog).toBe(200)
    expect(runtime.telemetry.metrics.renderPrometheus()).toMatch(/^clinmesh_due_work_backlog_count 0$/m)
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

  it('preserves WallBusinessClock previousNow across transient tick listener failure retries and skips listeners unsubscribed mid-notify', () => {
    let injectedMs = Date.parse('2026-08-25T09:00:00.000Z')
    const wallClock = createBusinessClock({
      mode: 'wall',
      now: () => new Date(injectedMs),
      tickIntervalMs: 60_000,
    })
    const context = { workspaceId: 'ws-wall', epoch: 'epoch-1' }

    let failNextTick = false
    const seenPreviousNow: Array<string | undefined> = []
    wallClock.onTick(event => seenPreviousNow.push(event.previousNow))
    wallClock.onTick(() => {
      if (failNextTick) {
        failNextTick = false
        throw new Error('transient wall tick listener error')
      }
    })

    // 1. Successful first tick establishes lastTickNow = 09:00:00Z.
    wallClock.triggerTick(context)
    expect(seenPreviousNow).toEqual([undefined])

    // 2. Next bucket fails inside a listener -> #lastTickNowByScope must NOT advance to 09:01:05Z.
    injectedMs = Date.parse('2026-08-25T09:01:05.000Z')
    failNextTick = true
    expect(() => wallClock.triggerTick(context)).toThrow('transient wall tick listener error')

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

  it('reuses CommandExecutor.businessClock by default in standalone SqliteUnitOfWork assembly', async () => {
    const db = createSeededClockDatabase()
    const fhir = new FhirRepository(db)
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database: db })
    const commands = new CommandExecutor(db, fhir, { businessClock: clock })
    const uow = new SqliteUnitOfWork({ database: db, fhir, commands })

    expect(uow.businessClock).toBe(commands.businessClock)

    const clockContext = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
    const actor: ActorContext = {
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
      deterministicSeed: 29,
      virtualTime: '2026-08-24T09:00:00+08:00',
      initialStateHash: 'b'.repeat(64),
    })

    const scanner = new RecordingDueScanner('default-shared-clock-scanner')
    const observedInTx: boolean[] = []
    uow.businessClock.onTick(() => {
      observedInTx.push(db.driver.inTransaction)
    })
    uow.businessClock.registerDueScanner(scanner)

    // Rollback inside commands.execute must discard uow.businessClock ticks cleanly.
    expect(() => commands.execute({
      context: actor,
      dataSchema: z.object({ clockRevision: z.number() }),
      expectedVersions: {},
      idempotencyKey: 'shared-clock-rollback-1',
      input: { target: '2026-08-25T10:00:00.000Z' },
      operation: 'scenario.advance-time',
    }, () => {
      uow.businessClock.advanceTo(clockContext, '2026-08-25T10:00:00.000Z')
      throw new Error('force rollback')
    })).toThrow('force rollback')
    expect(observedInTx).toEqual([])
    await uow.businessClock.waitForDueWork(clockContext)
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
      const advanced = uow.businessClock.advanceTo(clockContext, '2026-08-25T10:00:00.000Z')
      return { data: { clockRevision: advanced.clockRevision }, effects: [] }
    })
    expect(observedInTx).toEqual([false])
    await uow.businessClock.waitForDueWork(clockContext)
    expect(scanner.scans).toHaveLength(1)
    expect(scanner.scans[0]!.clockRevision).toBe(2)
  })

  it('rejects advanceTo inside unmanaged ambient SQLite transactions (including nested savepoints) and drains higher-revision reentrant DueScanner ticks', async () => {
    const db = createSeededClockDatabase()
    const clock = createBusinessClock({ mode: 'virtual', now: () => new Date(0), database: db })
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

    // 2. Reentrant higher-revision advance during listDue is queued and drained iteratively after the current scan finishes.
    const scannedRevisions: number[] = []
    clock.registerDueScanner({
      id: 'reentrant-higher-revision-scanner',
      listDue(input) {
        scannedRevisions.push(input.clockRevision)
        if (input.clockRevision === 2) {
          clock.advanceTo(context, '2026-08-26T09:00:00+08:00')
        }
        return { items: [] }
      },
      async handle() {},
    })
    clock.advanceTo(context, '2026-08-25T09:00:00+08:00')
    await clock.waitForDueWork(context)
    expect(clock.revision(context)).toBe(3)
    expect(scannedRevisions).toEqual([2, 3])
  })

  it('isolates post-commit onTick/DueScanner errors in SqliteUnitOfWork.runInTransaction and drains queued higher-revision ticks when listDue throws', async () => {
    const db = createSeededClockDatabase()
    const errors: unknown[] = []
    const clock = createBusinessClock({ dueWork: { onError: error => errors.push(error) }, mode: 'virtual', now: () => new Date(0), database: db })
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
    const readError = new Error('uow post-commit scanner threw')
    failingUowScanner.failNextWith(readError)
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
    await clock.waitForDueWork(context)
    expect(failingUowScanner.scans).toHaveLength(0)
    expect(errors).toEqual([readError])

    unsubThrowingListener()
    unsubFailingScanner()
    unsubObserver()

    // 2. When DueScanner.listDue throws AFTER a reentrant higher-revision tick was queued,
    //    the queued higher-revision tick MUST still be delivered (never wiped in finally).
    const deliveredRevisions: number[] = []
    const reentrantError = new Error('listDue rev 3 failed after advancing to rev 4')
    const unsubReentrantFail = clock.registerDueScanner({
      id: 'reentrant-throw-preserves-pending-scanner',
      listDue(input) {
        deliveredRevisions.push(input.clockRevision)
        if (input.clockRevision === 3) {
          clock.advanceTo(context, '2026-08-27T09:00:00+08:00') // queues revision 4 while rev 3 is in-flight
          throw reentrantError
        }
        return { items: [] }
      },
      async handle() {},
    })

    expect(clock.advanceTo(context, '2026-08-26T09:00:00+08:00').clockRevision).toBe(3)
    await clock.waitForDueWork(context)
    expect(errors).toEqual([readError, reentrantError])
    expect(clock.revision(context)).toBe(4)
    expect(deliveredRevisions).toEqual([3, 4])

    // Also verify post-commit isolated UoW path delivers both rev 5 (throws) and reentrant rev 6 cleanly without throwing to caller.
    const isolatedDelivered: number[] = []
    const isolatedError = new Error('uow listDue rev 5 failed after advancing to rev 6')
    const unsubIsolatedReentrant = clock.registerDueScanner({
      id: 'uow-reentrant-throw-preserves-pending-scanner',
      listDue(input) {
        isolatedDelivered.push(input.clockRevision)
        if (input.clockRevision === 5) {
          clock.advanceTo(context, '2026-08-29T09:00:00+08:00') // queues revision 6
          throw isolatedError
        }
        return { items: [] }
      },
      async handle() {},
    })
    const uowRes = uow.runInTransaction(() => clock.advanceTo(context, '2026-08-28T09:00:00+08:00').clockRevision)
    expect(uowRes).toBe(5)
    await clock.waitForDueWork(context)
    expect(errors).toEqual([readError, reentrantError, isolatedError])
    expect(clock.revision(context)).toBe(6)
    expect(isolatedDelivered).toEqual([5, 6])

    unsubReentrantFail()
    unsubIsolatedReentrant()
  })
})

it('SYS-02 HTTP 重启继续走时，快进跨天后重启，回滚不留时间、版本或到期通知', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clock-restart-'))
  tempDirs.push(dir)
  let wall = Date.parse('2027-12-31T15:59:59.950Z')
  const boot = async () => {
    const password = 'Synthetic-Clock-Test-2026!'
    const runtime = await createClinMeshRuntime({
      databasePath: join(dir, 'world.sqlite'), demoPassword: password, migrationMode: 'apply',
      authBaseUrl: 'http://localhost', trustedOrigins: ['http://localhost'],
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      passwordHasher: FAST_TEST_PASSWORD_HASHER, now: () => new Date(wall),
    })
    const login = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password }),
    })
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    const headers = { cookie, origin: 'http://localhost', 'content-type': 'application/json',
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator' }
    const read = async () => z.object({ now: z.string(), revision: z.number() }).parse(
      await (await runtime.app.request('/api/his/v1/workspace/clock', { headers })).json())
    const scenario = z.object({ scenarioRunId: z.string(), virtualTime: z.string() }).parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers })).json())
    expect(Date.parse(scenario.virtualTime)).toBe(Date.parse((await read()).now))
    const advance = (targetVirtualTime: string) => runtime.app.request(
      '/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/advance-time', {
        method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ input: { expectedVirtualTime: scenario.virtualTime, targetVirtualTime } }),
      })
    return { runtime, read, advance }
  }
  const first = await boot()
  try {
    expect(Date.parse((await first.read()).now)).toBe(wall)
  } finally { await first.runtime.close() }
  wall += 25
  const second = await boot()
  try {
    expect(Date.parse((await second.read()).now)).toBe(wall)
    const before = await second.read()
    const ticks: string[] = []
    second.runtime.workflow.businessClock.onTick(event => ticks.push(event.now))
    second.runtime.database.driver.exec(`CREATE TEMP TRIGGER fail_clock AFTER UPDATE OF virtual_time
      ON scenario_epoch_state BEGIN SELECT RAISE(ABORT, 'clock rollback'); END`)
    const target = '2027-12-31T16:30:00.123Z'
    expect((await second.advance(target)).status).toBe(500)
    expect(await second.read()).toEqual(before)
    expect(ticks).toEqual([])
    second.runtime.database.driver.exec('DROP TRIGGER fail_clock')
    wall += 10
    expect((await second.advance(target)).status).toBe(200)
    expect(ticks).toEqual([target])
  } finally { await second.runtime.close() }
  wall += 1234
  const third = await boot()
  try {
    expect(await third.read()).toMatchObject({ now: '2027-12-31T16:30:01.357Z', revision: 2 })
  } finally { await third.runtime.close() }
})

it('旧静态锚只向前校准，重启幂等，事件时点优先且审计失败整体回滚', () => {
  const database = createSeededClockDatabase()
  const scope = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
  const wall = new Date('2026-12-19T02:00:00.234Z')
  const clock = createBusinessClock({ mode: 'virtual', database, now: () => wall })
  clock.state.seedEpochState({ ...scope, scenarioId: 'clock-test-scenario', deterministicSeed: 42,
    virtualTime: '2026-08-24T09:00:00+08:00', initialStateHash: 'seed' })
  const unit = new SqliteUnitOfWork({ database, businessClock: clock, fhir: new FhirRepository(database, {
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
  }) })
  const ticks: string[] = []
  clock.onTick(event => ticks.push(event.now))
  database.driver.exec(`UPDATE scenario_epoch_state SET wall_anchor_ms=NULL;
    CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'audit failed'); END`)
  expect(clock.now(scope)).toBe('2026-08-24T09:00:00+08:00')
  expect(() => calibrateSandboxClocks(unit, clock, [caseSimulationModule])).toThrow('audit failed')
  expect(database.driver.prepare('SELECT * FROM coronary_time_advance').all()).toEqual([])
  expect(database.driver.prepare('SELECT wall_anchor_ms FROM scenario_epoch_state').get()).toEqual({ wall_anchor_ms: null })
  expect(ticks).toEqual([])
  database.driver.exec('DROP TRIGGER fail_audit')
  calibrateSandboxClocks(unit, clock, [caseSimulationModule])
  calibrateSandboxClocks(unit, clock, [caseSimulationModule])
  expect(ticks).toEqual([wall.toISOString()])
  expect(clock.revision(scope)).toBe(2)
  const event = '2026-12-21T12:30:00.789Z'
  database.driver.prepare('INSERT INTO coronary_time_advance VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(scope.workspaceId, scope.epoch, 'test-case', 1, event, 1, 'service')
  calibrateSandboxClocks(unit, clock, [caseSimulationModule])
  expect(clock.now(scope)).toEqual(event)
  expect(ticks).toEqual([wall.toISOString(), event])
  expect(clock.revision(scope)).toBe(3)
})

it('预问诊切片重启校准旧锚，忽略未装配模块的水位且只写审计', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clock-previsit-'))
  tempDirs.push(dir)
  const preset = 'previsit-only'
  const wall = new Date('2026-12-19T04:00:00.123Z')
  const boot = () => createClinMeshRuntime({
    assembly: { preset, enabledModules: getPresetDefaultEnabledModuleIds({ preset }) },
    databasePath: join(dir, 'world.sqlite'), migrationMode: 'apply', demoPassword: 'Synthetic-Clock-Test-2026!',
    authBaseUrl: 'http://localhost', trustedOrigins: ['http://localhost'],
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    passwordHasher: FAST_TEST_PASSWORD_HASHER, now: () => wall,
  })
  const first = await boot()
  try {
    expect(first.bootedModules).not.toContain('case-simulation')
    first.database.driver.exec(`
      UPDATE scenario_epoch_state SET virtual_time = '2026-08-24T01:00:00.000Z', wall_anchor_ms = NULL;
      INSERT INTO coronary_time_advance
        SELECT workspace_id, epoch, '*', 99, '2027-01-01T00:00:00.000Z', 1, 'service' FROM scenario_epoch_state;
    `)
  } finally { await first.close() }
  const second = await boot()
  try {
    const db = second.database.driver
    expect(db.prepare('SELECT virtual_time FROM scenario_epoch_state').get()).toEqual({ virtual_time: wall.toISOString() })
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE operation='scenario.clock-calibration'").get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT service FROM coronary_time_advance').all()).toEqual([{ service: 'service' }])
  } finally { await second.close() }
})

it('可选模块启动失败时只登记最终装配的水位', async () => {
  const database = createSeededClockDatabase()
  const scope = { workspaceId: 'ws-clock', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
  const clock = createBusinessClock({ mode: 'virtual', database, now: () => new Date('2026-12-19T02:00:00Z') })
  clock.state.seedEpochState({ ...scope, scenarioId: 'clock-test-scenario', deterministicSeed: 42,
    virtualTime: '2026-12-19T02:00:00.000Z', initialStateHash: 'seed' })
  const unitOfWork = new SqliteUnitOfWork({ database, businessClock: clock, fhir: new FhirRepository(database, {
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
  }) })
  const host = await ModuleHost.boot({
    unitOfWork,
    enabledModules: ['identity', 'voice'],
    modules: [{
      id: 'identity', worlds: ['sandbox'], tier: 'core', layer: 1, requires: [], register() {},
      registerClockCalibration(registry) {
        registry.registerOccurrenceWatermark(() => Date.parse('2026-12-20T01:00:00Z'))
      },
    }],
    optionalLoader: new OptionalModuleLoader([['voice', async () => ({
      id: 'voice', worlds: ['sandbox'], tier: 'optional', layer: 4, requires: ['identity'], register() {},
      registerClockCalibration(registry) {
        registry.registerOccurrenceWatermark(() => Date.parse('2026-12-21T01:00:00Z'))
      },
      start() { throw new Error('voice unavailable') },
    })]]),
  })
  try {
    expect(host.safeMode).toBe(true)
    expect(host.bootedModules).toEqual(['identity'])
    expect(clock.now(scope)).toBe('2026-12-20T01:00:00.000Z')
  } finally { await host.shutdown() }
})
