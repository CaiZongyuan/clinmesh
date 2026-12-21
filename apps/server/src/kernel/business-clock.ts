import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../infrastructure/sqlite/workspace-repository.ts'
import type { BusinessClockContext, BusinessClockMode, BusinessClockTickEvent } from './business-clock-types.ts'
import { DueWorkScheduler, businessClockScopeKey, type DueWorkOptions, type DueWorkScanner } from './due-work.ts'

export type { BusinessClockContext, BusinessClockMode, BusinessClockTickEvent } from './business-clock-types.ts'

export interface EpochClockState {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly scenarioId: string
  readonly deterministicSeed: number
  readonly virtualTime: string
  readonly clockRevision: number
  readonly initialStateHash: string
}

export interface SeedEpochClockStateInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly scenarioId: string
  readonly deterministicSeed: number
  readonly virtualTime?: string
  readonly initialStateHash: string
  readonly clockRevision?: number
}

export type BusinessClockTickListener = (event: BusinessClockTickEvent) => void

export interface BusinessClockAdvanceResult {
  readonly virtualTime: string
  readonly previousVirtualTime: string
  readonly clockRevision: number
  readonly changed: boolean
}

export interface BusinessClockStateStore {
  hasEpochState(workspaceId: string, epoch: string): boolean
  readEpochState(context: BusinessClockContext): EpochClockState | undefined
  seedEpochState(input: SeedEpochClockStateInput): void
}

export type BusinessClockErrorCode =
  | 'CLOCK_ADVANCE_NOT_SUPPORTED'
  | 'CLOCK_BACKWARD_ADVANCE'
  | 'CLOCK_STATE_MISSING'
  | 'DUPLICATE_DUE_SCANNER'
  | 'INVALID_CLOCK_CONFIG'
  | 'INVALID_CLOCK_TIME'
  | 'INVALID_DUE_SCANNER'
  | 'UNMANAGED_CLOCK_TRANSACTION'

export class BusinessClockError extends Error {
  readonly code: BusinessClockErrorCode

  constructor(code: BusinessClockErrorCode, message: string) {
    super(message)
    this.name = 'BusinessClockError'
    this.code = code
  }
}

export interface BusinessClock {
  readonly mode: BusinessClockMode
  now(context: BusinessClockContext): string
  tryNow(context: BusinessClockContext): string | undefined
  revision(context: BusinessClockContext): number
  advanceTo(
    context: BusinessClockContext,
    targetIso: string,
  ): BusinessClockAdvanceResult
  onTick(listener: BusinessClockTickListener): () => void
  registerDueScanner<Payload>(scanner: DueWorkScanner<Payload>): () => void
  waitForDueWork(context: BusinessClockContext): Promise<void>
  readonly dueWorkBacklogCount: number
}

interface PreparedStatement {
  get(...params: unknown[]): unknown
  run(...params: unknown[]): unknown
}

interface AdvanceTransactionOutcome {
  readonly result: BusinessClockAdvanceResult
  readonly tickEvent: BusinessClockTickEvent | undefined
}

const isoDatetimeWithOffsetSchema = z.iso.datetime({ offset: true })

const virtualTimeRowSchema = z.object({
  wall_anchor_ms: z.number().int().nullable(),
  virtual_time: isoDatetimeWithOffsetSchema,
}).strict()

const clockRevisionRowSchema = z.object({
  clock_revision: z.number().int().positive(),
}).strict()

const updatedClockRowSchema = z.object({
  clock_revision: z.number().int().positive(),
  virtual_time: isoDatetimeWithOffsetSchema,
}).strict()

const epochStateRowSchema = z.object({
  clock_revision: z.number().int().positive(),
  deterministic_seed: z.number().int(),
  epoch: z.string().min(1),
  initial_state_hash: z.string().min(1),
  scenario_id: z.string().min(1),
  scenario_run_id: z.string().min(1),
  virtual_time: isoDatetimeWithOffsetSchema,
  workspace_id: z.string().min(1),
}).strict()

export class SqliteEpochClockStateStore implements BusinessClockStateStore {
  readonly #database: ClinMeshDatabase
  #hasEpochStateStmt: PreparedStatement | undefined
  #readEpochStateByEpochStmt: PreparedStatement | undefined
  #readEpochStateByRunStmt: PreparedStatement | undefined
  #readVirtualTimeByEpochStmt: PreparedStatement | undefined
  #readVirtualTimeByRunStmt: PreparedStatement | undefined
  #readClockRevisionByEpochStmt: PreparedStatement | undefined
  #readClockRevisionByRunStmt: PreparedStatement | undefined
  #seedEpochStateStmt: PreparedStatement | undefined
  #updateVirtualTimeByEpochStmt: PreparedStatement | undefined
  #updateVirtualTimeByRunStmt: PreparedStatement | undefined

  constructor(database: ClinMeshDatabase, private readonly wallNow = () => new Date()) {
    this.#database = database
  }

  hasEpochState(workspaceId: string, epoch: string): boolean {
    this.#hasEpochStateStmt ??= this.#database.driver.prepare(`
      SELECT 1
      FROM scenario_epoch_state
      WHERE workspace_id = ? AND epoch = ?
      LIMIT 1
    `)
    return this.#hasEpochStateStmt.get(workspaceId, epoch) !== undefined
  }

  readEpochState(context: BusinessClockContext): EpochClockState | undefined {
    let rawRow: unknown
    if (context.scenarioRunId === undefined) {
      this.#readEpochStateByEpochStmt ??= this.#database.driver.prepare(`
        SELECT
          workspace_id,
          epoch,
          scenario_run_id,
          scenario_id,
          deterministic_seed,
          virtual_time,
          clock_revision,
          initial_state_hash
        FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ?
      `)
      rawRow = this.#readEpochStateByEpochStmt.get(context.workspaceId, context.epoch)
    } else {
      this.#readEpochStateByRunStmt ??= this.#database.driver.prepare(`
        SELECT
          workspace_id,
          epoch,
          scenario_run_id,
          scenario_id,
          deterministic_seed,
          virtual_time,
          clock_revision,
          initial_state_hash
        FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
      `)
      rawRow = this.#readEpochStateByRunStmt.get(
        context.workspaceId,
        context.epoch,
        context.scenarioRunId,
      )
    }
    if (rawRow === undefined) return undefined
    const row = epochStateRowSchema.parse(rawRow)
    return {
      workspaceId: row.workspace_id,
      epoch: row.epoch,
      scenarioRunId: row.scenario_run_id,
      scenarioId: row.scenario_id,
      deterministicSeed: row.deterministic_seed,
      virtualTime: row.virtual_time,
      clockRevision: row.clock_revision,
      initialStateHash: row.initial_state_hash,
    }
  }

  readVirtualTime(context: BusinessClockContext, wallMs = this.wallNow().getTime()): string | undefined {
    let rawRow: unknown
    if (context.scenarioRunId === undefined) {
      this.#readVirtualTimeByEpochStmt ??= this.#database.driver.prepare(`
        SELECT virtual_time, wall_anchor_ms
        FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ?
      `)
      rawRow = this.#readVirtualTimeByEpochStmt.get(context.workspaceId, context.epoch)
    } else {
      this.#readVirtualTimeByRunStmt ??= this.#database.driver.prepare(`
        SELECT virtual_time, wall_anchor_ms
        FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
      `)
      rawRow = this.#readVirtualTimeByRunStmt.get(
        context.workspaceId,
        context.epoch,
        context.scenarioRunId,
      )
    }
    const row = virtualTimeRowSchema.optional().parse(rawRow)
    if (!row) return undefined
    // Legacy static epochs stay frozen until the final assembly calibrates them.
    if (row.wall_anchor_ms === null) return row.virtual_time
    const elapsed = Math.max(0, wallMs - row.wall_anchor_ms)
    return elapsed === 0 ? row.virtual_time : new Date(Date.parse(row.virtual_time) + elapsed).toISOString()
  }

  readClockRevision(context: BusinessClockContext): number | undefined {
    let rawRow: unknown
    if (context.scenarioRunId === undefined) {
      this.#readClockRevisionByEpochStmt ??= this.#database.driver.prepare(`
        SELECT clock_revision
        FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ?
      `)
      rawRow = this.#readClockRevisionByEpochStmt.get(context.workspaceId, context.epoch)
    } else {
      this.#readClockRevisionByRunStmt ??= this.#database.driver.prepare(`
        SELECT clock_revision
        FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
      `)
      rawRow = this.#readClockRevisionByRunStmt.get(
        context.workspaceId,
        context.epoch,
        context.scenarioRunId,
      )
    }
    return clockRevisionRowSchema.optional().parse(rawRow)?.clock_revision
  }

  seedEpochState(input: SeedEpochClockStateInput): void {
    const wallMs = this.wallNow().getTime()
    const local = new Date(wallMs + 8 * 3600_000).toISOString()
    const initial = local.slice(0, local.endsWith('.000Z') ? -5 : -1) + '+08:00'
    const virtualTimeResult = isoDatetimeWithOffsetSchema.safeParse(input.virtualTime ?? initial)
    if (!virtualTimeResult.success) {
      throw new BusinessClockError(
        'INVALID_CLOCK_TIME',
        `Invalid initial virtualTime "${input.virtualTime}": must be an ISO-8601 datetime with offset`,
      )
    }
    const clockRevision = input.clockRevision ?? 1
    if (!Number.isSafeInteger(clockRevision) || clockRevision <= 0) {
      throw new BusinessClockError(
        'INVALID_CLOCK_CONFIG',
        `Invalid initial clockRevision "${String(clockRevision)}": must be a positive integer`,
      )
    }
    this.#seedEpochStateStmt ??= this.#database.driver.prepare(`
      INSERT INTO scenario_epoch_state (
        workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed,
        virtual_time, clock_revision, initial_state_hash, wall_anchor_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.#seedEpochStateStmt.run(
      input.workspaceId,
      input.epoch,
      input.scenarioRunId,
      input.scenarioId,
      input.deterministicSeed,
      virtualTimeResult.data,
      clockRevision,
      input.initialStateHash,
      wallMs,
    )
  }

  updateVirtualTime(
    context: BusinessClockContext,
    targetIso: string,
    changed: boolean,
    wallMs: number,
  ): { readonly virtualTime: string; readonly clockRevision: number } | undefined {
    let rawRow: unknown
    if (context.scenarioRunId === undefined) {
      this.#updateVirtualTimeByEpochStmt ??= this.#database.driver.prepare(`
        UPDATE scenario_epoch_state
        SET virtual_time = ?, wall_anchor_ms = ?, clock_revision = clock_revision + ?
        WHERE workspace_id = ? AND epoch = ?
        RETURNING virtual_time, clock_revision
      `)
      rawRow = this.#updateVirtualTimeByEpochStmt.get(
        targetIso,
        wallMs,
        changed ? 1 : 0,
        context.workspaceId,
        context.epoch,
      )
    } else {
      this.#updateVirtualTimeByRunStmt ??= this.#database.driver.prepare(`
        UPDATE scenario_epoch_state
        SET virtual_time = ?, wall_anchor_ms = ?, clock_revision = clock_revision + ?
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
        RETURNING virtual_time, clock_revision
      `)
      rawRow = this.#updateVirtualTimeByRunStmt.get(
        targetIso,
        wallMs,
        changed ? 1 : 0,
        context.workspaceId,
        context.epoch,
        context.scenarioRunId,
      )
    }
    if (rawRow === undefined) return undefined
    const parsed = updatedClockRowSchema.parse(rawRow)
    return {
      virtualTime: parsed.virtual_time,
      clockRevision: parsed.clock_revision,
    }
  }
}

export function createEpochClockStateStore(database: ClinMeshDatabase): BusinessClockStateStore {
  return new SqliteEpochClockStateStore(database)
}

export interface VirtualBusinessClockOptions {
  readonly mode: 'virtual'
  readonly now?: () => Date
  readonly database: ClinMeshDatabase
  readonly dueWork?: DueWorkOptions
}

abstract class BusinessClockWithTicks {
  readonly #tickListeners = new Set<BusinessClockTickListener>()
  readonly #scannerIds = new Set<string>()
  readonly #dueWork: DueWorkScheduler

  protected constructor(options: DueWorkOptions) {
    this.#dueWork = new DueWorkScheduler(options)
  }

  onTick(listener: BusinessClockTickListener): () => void {
    this.#tickListeners.add(listener)
    return () => {
      this.#tickListeners.delete(listener)
    }
  }

  registerDueScanner<Payload>(scanner: DueWorkScanner<Payload>): () => void {
    const id = scanner.id.trim()
    if (id.length === 0) {
      throw new BusinessClockError(
        'INVALID_DUE_SCANNER',
        'DueWorkScanner.id must be a non-empty string',
      )
    }
    if (this.#scannerIds.has(id)) {
      throw new BusinessClockError(
        'DUPLICATE_DUE_SCANNER',
        `DueWorkScanner "${id}" is already registered on this BusinessClock`,
      )
    }
    this.#scannerIds.add(id)
    const unregister = this.#dueWork.register(scanner)
    let registered = true
    return () => {
      if (!registered) return
      registered = false
      this.#scannerIds.delete(id)
      unregister()
    }
  }

  waitForDueWork(context: BusinessClockContext): Promise<void> {
    return this.#dueWork.wait(context)
  }

  get dueWorkBacklogCount(): number {
    return this.#dueWork.backlogCount
  }

  closeDueWork(): Promise<void> {
    return this.#dueWork.close()
  }

  protected notifyTick(
    event: BusinessClockTickEvent,
    options: { readonly isolateErrors?: boolean } = {},
  ): void {
    this.#dueWork.schedule(event)
    const snapshot = Array.from(this.#tickListeners)
    for (const listener of snapshot) {
      if (!this.#tickListeners.has(listener)) continue
      if (options.isolateErrors === true) {
        try {
          listener(event)
        } catch {
          // Isolate post-commit tick failures so committed commands and subsequent listeners proceed.
        }
      } else {
        listener(event)
      }
    }
  }
}

export class VirtualBusinessClock extends BusinessClockWithTicks implements BusinessClock {
  readonly mode = 'virtual' as const
  readonly state: BusinessClockStateStore
  readonly #database: ClinMeshDatabase
  readonly #state: SqliteEpochClockStateStore
  readonly #pendingTickStack: BusinessClockTickEvent[][] = []

  // Sample once for both anchors. A rollback after elapsed time must also preserve
  // the last observed instant, even when the wall is still ahead of the anchor.
  #lastWallMs = -Infinity
  #sampleWall = () => {
    this.#lastWallMs = Math.max(this.#lastWallMs, this.wallNow().getTime())
    return new Date(this.#lastWallMs)
  }

  calibrate(context: BusinessClockContext, latestMs: number) {
    const frame = this.#pendingTickStack.at(-1)
    if (!frame || !this.#database.driver.inTransaction) {
      throw new BusinessClockError('UNMANAGED_CLOCK_TRANSACTION', 'Calibration requires a managed transaction')
    }
    const wallMs = this.#sampleWall().getTime()
    const legacy = this.#database.driver.prepare(`
      UPDATE scenario_epoch_state SET wall_anchor_ms = ?
      WHERE workspace_id = ? AND epoch = ? AND wall_anchor_ms IS NULL
    `).run(wallMs, context.workspaceId, context.epoch).changes
    const current = this.#state.readVirtualTime(context, wallMs)
    if (!current || (!legacy && Date.parse(current) >= latestMs)) return undefined
    const targetMs = Math.max(wallMs, latestMs, Date.parse(current))
    if (targetMs === Date.parse(current)) return undefined
    const outcome = this.#applyAdvanceInTransaction(context, new Date(targetMs).toISOString(), targetMs, wallMs)
    if (outcome.tickEvent) frame.push(outcome.tickEvent)
    return outcome.tickEvent
  }

  readonly tickIntervalMs = DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS

  triggerTick(context: BusinessClockContext): void {
    this.notifyTick({ mode: this.mode, context, now: this.now(context), revision: this.revision(context) })
  }

  constructor(database: ClinMeshDatabase, dueWork: DueWorkOptions = {}, private readonly wallNow = () => new Date()) {
    let { isEpochActive } = dueWork
    if (isEpochActive === undefined) {
      const workspaces = new WorkspaceRepository(database)
      isEpochActive = ({ workspaceId, epoch }) => workspaces.isEpochActive(workspaceId, epoch)
    }
    super({ ...dueWork, isEpochActive })
    this.#database = database
    this.#state = new SqliteEpochClockStateStore(database, this.#sampleWall)
    this.state = {
      hasEpochState: (workspaceId, epoch) => this.#state.hasEpochState(workspaceId, epoch),
      readEpochState: context => this.#state.readEpochState(context),
      seedEpochState: input => this.#state.seedEpochState(input),
    }
  }

  now(context: BusinessClockContext): string {
    const value = this.tryNow(context)
    if (value === undefined) {
      throw new BusinessClockError(
        'CLOCK_STATE_MISSING',
        `Business clock state not found for workspace "${context.workspaceId}" epoch "${context.epoch}"`,
      )
    }
    return value
  }

  tryNow(context: BusinessClockContext): string | undefined {
    return this.#state.readVirtualTime(context)
  }

  revision(context: BusinessClockContext): number {
    const rev = this.#state.readClockRevision(context)
    if (rev === undefined) {
      throw new BusinessClockError(
        'CLOCK_STATE_MISSING',
        `Business clock state not found for workspace "${context.workspaceId}" epoch "${context.epoch}"`,
      )
    }
    return rev
  }

  /**
   * Kernel-internal: buffers tick events from a transaction or savepoint until outermost `COMMIT`.
   */
  beginTransactionTickScope(): void {
    this.#pendingTickStack.push([])
  }

  /**
   * Kernel-internal: merges a released savepoint's queued ticks into the parent scope, or
   * flushes queued ticks synchronously after the outermost transaction has committed.
   */
  commitTransactionTickScope(options: { readonly isolateErrors?: boolean } = {}): void {
    const frame = this.#pendingTickStack.pop()
    if (frame === undefined || frame.length === 0) return
    const parent = this.#pendingTickStack[this.#pendingTickStack.length - 1]
    if (parent !== undefined) {
      parent.push(...frame)
      return
    }
    for (const event of frame) {
      this.notifyTick(event, options)
    }
  }

  /**
   * Kernel-internal: reports whether the clock is inside a managed transaction tick scope
   * opened by `CommandExecutor.execute` or `SqliteUnitOfWork.runInTransaction`.
   */
  hasActiveTransactionTickScope(): boolean {
    return this.#pendingTickStack.length > 0
  }

  /**
   * Kernel-internal: discards queued tick notifications from a rolled-back transaction or savepoint.
   */
  rollbackTransactionTickScope(): void {
    this.#pendingTickStack.pop()
  }

  #applyAdvanceInTransaction(
    context: BusinessClockContext,
    targetIso: string,
    targetMs: number,
    wallMs = this.#sampleWall().getTime(),
  ): AdvanceTransactionOutcome {
    const current = this.#state.readVirtualTime(context, wallMs)
    if (current === undefined) {
      throw new BusinessClockError(
        'CLOCK_STATE_MISSING',
        `Business clock state not found for workspace "${context.workspaceId}" epoch "${context.epoch}"`,
      )
    }
    const currentMs = Date.parse(current)
    if (targetMs < currentMs) {
      throw new BusinessClockError(
        'CLOCK_BACKWARD_ADVANCE',
        `Cannot advance virtual business clock backwards from "${current}" to "${targetIso}"`,
      )
    }
    const changed = targetMs !== currentMs
    const updated = this.#state.updateVirtualTime(context, targetIso, changed, wallMs)
    if (updated === undefined) {
      throw new BusinessClockError(
        'CLOCK_STATE_MISSING',
        `Business clock state not found for workspace "${context.workspaceId}" epoch "${context.epoch}"`,
      )
    }
    const tickEvent: BusinessClockTickEvent | undefined = changed
      ? {
          mode: this.mode,
          context,
          now: updated.virtualTime,
          revision: updated.clockRevision,
          previousNow: current,
        }
      : undefined
    return {
      result: {
        virtualTime: updated.virtualTime,
        previousVirtualTime: current,
        clockRevision: updated.clockRevision,
        changed,
      },
      tickEvent,
    }
  }

  advanceTo(
    context: BusinessClockContext,
    targetIso: string,
  ): BusinessClockAdvanceResult {
    const parsedTarget = isoDatetimeWithOffsetSchema.safeParse(targetIso)
    if (!parsedTarget.success) {
      throw new BusinessClockError(
        'INVALID_CLOCK_TIME',
        `Invalid targetIso "${targetIso}": must be an ISO-8601 datetime with offset`,
      )
    }
    const targetMs = Date.parse(parsedTarget.data)

    if (!this.#database.driver.inTransaction) {
      this.#database.driver.exec('BEGIN IMMEDIATE')
      let outcome: AdvanceTransactionOutcome
      try {
        outcome = this.#applyAdvanceInTransaction(context, parsedTarget.data, targetMs)
        this.#database.driver.exec('COMMIT')
      } catch (error) {
        if (this.#database.driver.inTransaction) {
          this.#database.driver.exec('ROLLBACK')
        }
        throw error
      }
      if (outcome.tickEvent !== undefined) {
        this.notifyTick(outcome.tickEvent)
      }
      return outcome.result
    }

    const currentFrame = this.#pendingTickStack[this.#pendingTickStack.length - 1]
    if (currentFrame === undefined) {
      throw new BusinessClockError(
        'UNMANAGED_CLOCK_TRANSACTION',
        'VirtualBusinessClock.advanceTo inside an active SQLite transaction must run through CommandExecutor.execute or SqliteUnitOfWork.runInTransaction so tick notifications remain post-commit',
      )
    }

    const outcome = this.#applyAdvanceInTransaction(context, parsedTarget.data, targetMs)
    if (outcome.tickEvent !== undefined) {
      currentFrame.push(outcome.tickEvent)
    }
    return outcome.result
  }
}

export const DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS = 60_000

export interface WallBusinessClockOptions {
  readonly mode: 'wall'
  readonly now?: () => Date
  readonly tickIntervalMs?: number
  readonly dueWork?: DueWorkOptions
}

export type BusinessClockOptions = VirtualBusinessClockOptions | WallBusinessClockOptions

export class WallBusinessClock extends BusinessClockWithTicks implements BusinessClock {
  readonly mode = 'wall' as const
  readonly tickIntervalMs: number
  readonly #wallNow: () => Date
  readonly #lastTickNowByScope = new Map<string, string>()

  constructor(options: Omit<WallBusinessClockOptions, 'mode'> = {}) {
    const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS
    if (!Number.isSafeInteger(tickIntervalMs) || tickIntervalMs <= 0) {
      throw new BusinessClockError(
        'INVALID_CLOCK_CONFIG',
        `Invalid wall clock tickIntervalMs "${String(tickIntervalMs)}": must be a positive safe integer`,
      )
    }
    super(options.dueWork ?? {})
    this.tickIntervalMs = tickIntervalMs
    this.#wallNow = options.now ?? (() => new Date())
  }

  #lastWallMs = -Infinity

  #readValidatedWallInstant(): { readonly iso: string; readonly ms: number } {
    const date = this.#wallNow()
    const ms = date.getTime()
    if (!Number.isFinite(ms)) {
      throw new BusinessClockError(
        'INVALID_CLOCK_TIME',
        'Wall business clock received an invalid Date value',
      )
    }
    this.#lastWallMs = Math.max(ms, this.#lastWallMs)
    return { iso: new Date(this.#lastWallMs).toISOString(), ms: this.#lastWallMs }
  }

  now(_context: BusinessClockContext): string {
    return this.#readValidatedWallInstant().iso
  }

  tryNow(context: BusinessClockContext): string {
    return this.now(context)
  }

  revision(_context: BusinessClockContext): number {
    const { ms } = this.#readValidatedWallInstant()
    return Math.floor(ms / this.tickIntervalMs)
  }

  advanceTo(
    _context: BusinessClockContext,
    _targetIso: string,
  ): BusinessClockAdvanceResult {
    throw new BusinessClockError(
      'CLOCK_ADVANCE_NOT_SUPPORTED',
      'BusinessClock.advanceTo is only supported in virtual mode',
    )
  }

  /**
   * Emits a wall tick for a scope selected by the runtime or by a test.
   * Never installs background timers and never mutates global clock state.
   */
  triggerTick(context: BusinessClockContext): BusinessClockTickEvent {
    const { iso, ms } = this.#readValidatedWallInstant()
    const revision = Math.floor(ms / this.tickIntervalMs)
    const key = businessClockScopeKey(context)
    const previousNow = this.#lastTickNowByScope.get(key)

    const event: BusinessClockTickEvent = {
      mode: this.mode,
      context,
      now: iso,
      revision,
      ...(previousNow === undefined ? {} : { previousNow }),
    }
    this.notifyTick(event)
    this.#lastTickNowByScope.set(key, iso)
    return event
  }
}

export function createBusinessClock(options: VirtualBusinessClockOptions): VirtualBusinessClock
export function createBusinessClock(options: WallBusinessClockOptions): WallBusinessClock
export function createBusinessClock(options: BusinessClockOptions): BusinessClock
export function createBusinessClock(options: BusinessClockOptions): BusinessClock {
  if (options.mode === 'wall') {
    return new WallBusinessClock({
      ...(options.dueWork === undefined ? {} : { dueWork: options.dueWork }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.tickIntervalMs === undefined ? {} : { tickIntervalMs: options.tickIntervalMs }),
    })
  }
  return new VirtualBusinessClock(options.database, options.dueWork, options.now)
}
