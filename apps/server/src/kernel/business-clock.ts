import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'

export type BusinessClockMode = 'virtual' | 'wall'

export interface BusinessClockContext {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId?: string
}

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
  readonly virtualTime: string
  readonly initialStateHash: string
  readonly clockRevision?: number
}

export interface BusinessClockTickEvent {
  readonly mode: BusinessClockMode
  readonly context: BusinessClockContext
  readonly now: string
  readonly revision: number
  readonly previousNow?: string
}

export type BusinessClockTickListener = (event: BusinessClockTickEvent) => void

export interface DueScanInput {
  readonly businessTime: string
  readonly clockRevision: number
  readonly context: BusinessClockContext
  readonly mode: BusinessClockMode
}

export interface DueScanner {
  readonly id: string
  scanDue(input: DueScanInput): void
}

export interface BusinessClockAdvanceOptions {
  /**
   * Optional pre-computed change flag (and previous timestamp) for callers such as
   * `InpatientAdmissionService.advanceTime` that have already read and validated monotonicity
   * in the same transaction, avoiding a redundant `SELECT` on hot paths.
   */
  readonly changed?: boolean
  readonly previousNow?: string
}

export interface BusinessClockAdvanceResult {
  readonly virtualTime: string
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
    options?: BusinessClockAdvanceOptions,
  ): BusinessClockAdvanceResult
  onTick(listener: BusinessClockTickListener): () => void
  registerDueScanner(scanner: DueScanner): () => void
}

const isoDatetimeWithOffsetSchema = z.iso.datetime({ offset: true })

const virtualTimeRowSchema = z.object({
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

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  hasEpochState(workspaceId: string, epoch: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM scenario_epoch_state
      WHERE workspace_id = ? AND epoch = ?
      LIMIT 1
    `).get(workspaceId, epoch) !== undefined
  }

  readEpochState(context: BusinessClockContext): EpochClockState | undefined {
    const rawRow = context.scenarioRunId === undefined
      ? this.#database.driver.prepare(`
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
        `).get(context.workspaceId, context.epoch)
      : this.#database.driver.prepare(`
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
        `).get(context.workspaceId, context.epoch, context.scenarioRunId)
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

  readVirtualTime(context: BusinessClockContext): string | undefined {
    const rawRow = context.scenarioRunId === undefined
      ? this.#database.driver.prepare(`
          SELECT virtual_time
          FROM scenario_epoch_state
          WHERE workspace_id = ? AND epoch = ?
        `).get(context.workspaceId, context.epoch)
      : this.#database.driver.prepare(`
          SELECT virtual_time
          FROM scenario_epoch_state
          WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
        `).get(context.workspaceId, context.epoch, context.scenarioRunId)
    return virtualTimeRowSchema.optional().parse(rawRow)?.virtual_time
  }

  readClockRevision(context: BusinessClockContext): number | undefined {
    const rawRow = context.scenarioRunId === undefined
      ? this.#database.driver.prepare(`
          SELECT clock_revision
          FROM scenario_epoch_state
          WHERE workspace_id = ? AND epoch = ?
        `).get(context.workspaceId, context.epoch)
      : this.#database.driver.prepare(`
          SELECT clock_revision
          FROM scenario_epoch_state
          WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
        `).get(context.workspaceId, context.epoch, context.scenarioRunId)
    return clockRevisionRowSchema.optional().parse(rawRow)?.clock_revision
  }

  seedEpochState(input: SeedEpochClockStateInput): void {
    const virtualTimeResult = isoDatetimeWithOffsetSchema.safeParse(input.virtualTime)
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
    this.#database.driver.prepare(`
      INSERT INTO scenario_epoch_state (
        workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed,
        virtual_time, clock_revision, initial_state_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.workspaceId,
      input.epoch,
      input.scenarioRunId,
      input.scenarioId,
      input.deterministicSeed,
      virtualTimeResult.data,
      clockRevision,
      input.initialStateHash,
    )
  }

  updateVirtualTime(
    context: BusinessClockContext,
    targetIso: string,
    changed: boolean,
  ): { readonly virtualTime: string; readonly clockRevision: number } | undefined {
    const rawRow = context.scenarioRunId === undefined
      ? this.#database.driver.prepare(`
          UPDATE scenario_epoch_state
          SET virtual_time = ?, clock_revision = clock_revision + ?
          WHERE workspace_id = ? AND epoch = ?
          RETURNING virtual_time, clock_revision
        `).get(targetIso, changed ? 1 : 0, context.workspaceId, context.epoch)
      : this.#database.driver.prepare(`
          UPDATE scenario_epoch_state
          SET virtual_time = ?, clock_revision = clock_revision + ?
          WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
          RETURNING virtual_time, clock_revision
        `).get(targetIso, changed ? 1 : 0, context.workspaceId, context.epoch, context.scenarioRunId)
    if (rawRow === undefined) return undefined
    const parsed = updatedClockRowSchema.parse(rawRow)
    return {
      virtualTime: parsed.virtual_time,
      clockRevision: parsed.clock_revision,
    }
  }
}

export function createEpochClockStateStore(database: ClinMeshDatabase): SqliteEpochClockStateStore {
  return new SqliteEpochClockStateStore(database)
}

export interface VirtualBusinessClockOptions {
  readonly mode: 'virtual'
  readonly database: ClinMeshDatabase
}

function scopeKey(context: Pick<BusinessClockContext, 'workspaceId' | 'epoch'>): string {
  return `${context.workspaceId}\0${context.epoch}`
}

class BusinessClockTickHub {
  readonly #tickListeners = new Set<BusinessClockTickListener>()
  readonly #scannerIds = new Set<string>()

  onTick(listener: BusinessClockTickListener): () => void {
    this.#tickListeners.add(listener)
    return () => {
      this.#tickListeners.delete(listener)
    }
  }

  registerDueScanner(scanner: DueScanner): () => void {
    const id = scanner.id.trim()
    if (id.length === 0) {
      throw new BusinessClockError(
        'INVALID_DUE_SCANNER',
        'DueScanner.id must be a non-empty string',
      )
    }
    if (this.#scannerIds.has(id)) {
      throw new BusinessClockError(
        'DUPLICATE_DUE_SCANNER',
        `DueScanner "${id}" is already registered on this BusinessClock`,
      )
    }
    this.#scannerIds.add(id)
    const lastScannedRevisionByScope = new Map<string, number>()

    const unsubscribe = this.onTick((event) => {
      const key = scopeKey(event.context)
      const lastRevision = lastScannedRevisionByScope.get(key)
      if (lastRevision !== undefined && event.revision <= lastRevision) {
        return
      }
      scanner.scanDue({
        businessTime: event.now,
        clockRevision: event.revision,
        context: event.context,
        mode: event.mode,
      })
      lastScannedRevisionByScope.set(key, event.revision)
    })

    let active = true
    return () => {
      if (!active) return
      active = false
      unsubscribe()
      this.#scannerIds.delete(id)
      lastScannedRevisionByScope.clear()
    }
  }

  notify(event: BusinessClockTickEvent): void {
    const snapshot = Array.from(this.#tickListeners)
    for (const listener of snapshot) {
      listener(event)
    }
  }
}

export class VirtualBusinessClock implements BusinessClock {
  readonly mode = 'virtual' as const
  readonly state: SqliteEpochClockStateStore
  readonly #hub = new BusinessClockTickHub()

  constructor(database: ClinMeshDatabase) {
    this.state = new SqliteEpochClockStateStore(database)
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
    return this.state.readVirtualTime(context)
  }

  revision(context: BusinessClockContext): number {
    const rev = this.state.readClockRevision(context)
    if (rev === undefined) {
      throw new BusinessClockError(
        'CLOCK_STATE_MISSING',
        `Business clock state not found for workspace "${context.workspaceId}" epoch "${context.epoch}"`,
      )
    }
    return rev
  }

  advanceTo(
    context: BusinessClockContext,
    targetIso: string,
    options: BusinessClockAdvanceOptions = {},
  ): BusinessClockAdvanceResult {
    const parsedTarget = isoDatetimeWithOffsetSchema.safeParse(targetIso)
    if (!parsedTarget.success) {
      throw new BusinessClockError(
        'INVALID_CLOCK_TIME',
        `Invalid targetIso "${targetIso}": must be an ISO-8601 datetime with offset`,
      )
    }
    const targetMs = Date.parse(parsedTarget.data)
    let changed = options.changed
    let previousNow = options.previousNow

    if (changed === undefined) {
      const current = this.tryNow(context)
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
          `Cannot advance virtual business clock backwards from "${current}" to "${parsedTarget.data}"`,
        )
      }
      changed = targetMs !== currentMs
      previousNow = current
    }

    const updated = this.state.updateVirtualTime(context, parsedTarget.data, changed)
    if (updated === undefined) {
      throw new BusinessClockError(
        'CLOCK_STATE_MISSING',
        `Business clock state not found for workspace "${context.workspaceId}" epoch "${context.epoch}"`,
      )
    }

    if (changed) {
      this.#hub.notify({
        mode: this.mode,
        context,
        now: updated.virtualTime,
        revision: updated.clockRevision,
        ...(previousNow === undefined ? {} : { previousNow }),
      })
    }

    return {
      virtualTime: updated.virtualTime,
      clockRevision: updated.clockRevision,
      changed,
    }
  }

  onTick(listener: BusinessClockTickListener): () => void {
    return this.#hub.onTick(listener)
  }

  registerDueScanner(scanner: DueScanner): () => void {
    return this.#hub.registerDueScanner(scanner)
  }
}

export const DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS = 60_000

export interface WallBusinessClockOptions {
  readonly mode: 'wall'
  readonly now?: () => Date
  readonly tickIntervalMs?: number
}

export type BusinessClockOptions = VirtualBusinessClockOptions | WallBusinessClockOptions

export class WallBusinessClock implements BusinessClock {
  readonly mode = 'wall' as const
  readonly tickIntervalMs: number
  readonly #wallNow: () => Date
  readonly #hub = new BusinessClockTickHub()
  readonly #lastTickNowByScope = new Map<string, string>()

  constructor(options: Omit<WallBusinessClockOptions, 'mode'> = {}) {
    const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_WALL_CLOCK_TICK_INTERVAL_MS
    if (!Number.isSafeInteger(tickIntervalMs) || tickIntervalMs <= 0) {
      throw new BusinessClockError(
        'INVALID_CLOCK_CONFIG',
        `Invalid wall clock tickIntervalMs "${String(tickIntervalMs)}": must be a positive safe integer`,
      )
    }
    this.tickIntervalMs = tickIntervalMs
    this.#wallNow = options.now ?? (() => new Date())
  }

  #readValidatedWallInstant(): { readonly iso: string; readonly ms: number } {
    const date = this.#wallNow()
    const ms = date.getTime()
    if (!Number.isFinite(ms)) {
      throw new BusinessClockError(
        'INVALID_CLOCK_TIME',
        'Wall business clock received an invalid Date value',
      )
    }
    return { iso: date.toISOString(), ms }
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
    _options?: BusinessClockAdvanceOptions,
  ): BusinessClockAdvanceResult {
    throw new BusinessClockError(
      'CLOCK_ADVANCE_NOT_SUPPORTED',
      'BusinessClock.advanceTo is only supported in virtual mode',
    )
  }

  onTick(listener: BusinessClockTickListener): () => void {
    return this.#hub.onTick(listener)
  }

  registerDueScanner(scanner: DueScanner): () => void {
    return this.#hub.registerDueScanner(scanner)
  }

  /**
   * Manual tick injection entry for `wall` mode (tests and future W4 tick scheduler).
   * Never installs background timers and never mutates global clock state.
   */
  triggerTick(context: BusinessClockContext): BusinessClockTickEvent {
    const { iso, ms } = this.#readValidatedWallInstant()
    const revision = Math.floor(ms / this.tickIntervalMs)
    const key = scopeKey(context)
    const previousNow = this.#lastTickNowByScope.get(key)
    this.#lastTickNowByScope.set(key, iso)

    const event: BusinessClockTickEvent = {
      mode: this.mode,
      context,
      now: iso,
      revision,
      ...(previousNow === undefined ? {} : { previousNow }),
    }
    this.#hub.notify(event)
    return event
  }
}

export function createBusinessClock(options: VirtualBusinessClockOptions): VirtualBusinessClock
export function createBusinessClock(options: WallBusinessClockOptions): WallBusinessClock
export function createBusinessClock(options: BusinessClockOptions): BusinessClock
export function createBusinessClock(options: BusinessClockOptions): BusinessClock {
  if (options.mode === 'wall') {
    return new WallBusinessClock({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.tickIntervalMs === undefined ? {} : { tickIntervalMs: options.tickIntervalMs }),
    })
  }
  return new VirtualBusinessClock(options.database)
}
