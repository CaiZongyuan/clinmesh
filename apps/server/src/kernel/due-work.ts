import type { BusinessClockContext, BusinessClockTickEvent } from './business-clock-types.ts'

const priorities = ['urgent', 'high', 'routine'] as const
const pageSize = 100
const workerCount = 4
const capacity = 200
const lowWaterMark = 100
const shutdownTimeoutMs = 5_000

export type DueWorkPriority = typeof priorities[number]

export interface DueWorkItem<Payload> {
  readonly key: string
  readonly priority: DueWorkPriority
  readonly payload: Payload
}

export interface DueWorkInput {
  readonly businessTime: string
  readonly clockRevision: number
  readonly context: BusinessClockContext
  readonly mode: BusinessClockTickEvent['mode']
}

export interface DueWorkQuery extends DueWorkInput {
  readonly afterCursor?: string
  readonly limit: number
}

export interface DueWorkScanner<Payload> {
  readonly id: string
  /** Read only. Use a stable cursor and order by priority, due time, and a unique tie-breaker. */
  listDue(input: DueWorkQuery): {
    readonly items: readonly DueWorkItem<Payload>[]
    readonly nextCursor?: string
  }
  /** Process one item idempotently in its own command or transaction so it is no longer due. */
  handle(item: DueWorkItem<Payload>, input: DueWorkInput): Promise<void>
}

export interface DueWorkOptions {
  readonly isEpochActive?: (context: BusinessClockContext) => boolean
  readonly onError?: (error: unknown) => void
}

interface QueuedItem {
  readonly key: string
  readonly priority: DueWorkPriority
  readonly run: () => Promise<void>
}

interface ScannerRegistration {
  active: boolean
  readonly lastScanned: Map<string, number>
  readonly list: (input: DueWorkInput, limit: number, afterCursor?: string) => {
    readonly items: readonly QueuedItem[]
    readonly nextCursor?: string
  }
}

interface ScanPosition {
  readonly scanner: ScannerRegistration
  readonly afterCursor?: string
}

interface Sweep {
  readonly input: DueWorkInput
  priority: DueWorkPriority
  readonly positions: Record<DueWorkPriority, ScanPosition[]>
  readonly failedKeys: Set<string>
}

interface Scope {
  readonly key: string
  latest: BusinessClockTickEvent
  sweep?: Sweep
  inactive?: true
  queued: number
  readonly pendingKeys: Set<string>
  readonly waiters: Array<() => void>
}

interface QueuedJob {
  readonly item: QueuedItem
  readonly scanner: ScannerRegistration
  readonly scope: Scope
  readonly sweep: Sweep
}

export function businessClockScopeKey(context: BusinessClockContext): string {
  return JSON.stringify([context.workspaceId, context.epoch])
}

export class DueWorkScheduler {
  readonly #options: DueWorkOptions
  readonly #scanners = new Set<ScannerRegistration>()
  readonly #scopes = new Map<string, Scope>()
  readonly #readyScopes = new Set<Scope>()
  readonly #queues: Record<DueWorkPriority, QueuedJob[]> = { urgent: [], high: [], routine: [] }
  readonly #running = new Set<Promise<void>>()
  #pageTask: NodeJS.Immediate | undefined
  #queued = 0
  #paused = false
  #closed = false
  #closePromise: Promise<void> | undefined

  constructor(options: DueWorkOptions) {
    this.#options = options
  }

  get backlogCount(): number {
    return this.#queued
  }

  register<Payload>(scanner: DueWorkScanner<Payload>): () => void {
    const registration: ScannerRegistration = {
      active: true,
      lastScanned: new Map(),
      list(input, limit, afterCursor) {
        const page = scanner.listDue({
          ...input,
          limit,
          ...(afterCursor === undefined ? {} : { afterCursor }),
        })
        if (page.items.length > limit || (afterCursor !== undefined && page.nextCursor === afterCursor)) {
          throw new Error('Due work scanner returned an oversized page or a non-advancing cursor')
        }
        let previousPriority = -1
        return {
          ...page,
          items: page.items.map(item => {
            const priority = priorities.indexOf(item.priority)
            if (priority < previousPriority) {
              throw new Error(`Due work scanner "${scanner.id}" returned a page with out-of-order priorities`)
            }
            previousPriority = priority
            return { key: item.key, priority: item.priority, run: () => scanner.handle(item, input) }
          }),
        }
      },
    }
    this.#scanners.add(registration)
    return () => {
      registration.active = false
      registration.lastScanned.clear()
      this.#scanners.delete(registration)
    }
  }

  schedule(event: BusinessClockTickEvent): void {
    if (this.#closed || this.#scanners.size === 0) return
    const key = businessClockScopeKey(event.context)
    const scope = this.#scopes.get(key)
    if (scope !== undefined) {
      if (event.revision > scope.latest.revision || (
        (event.mode === 'virtual' || scope.sweep === undefined) && event.revision === scope.latest.revision
        && Date.parse(event.now) > Date.parse(scope.latest.now)
      )) {
        scope.latest = event
      }
      return
    }
    const pending: Scope = {
      key,
      latest: event,
      queued: 0,
      pendingKeys: new Set(),
      waiters: [],
    }
    this.#scopes.set(key, pending)
    this.#readyScopes.add(pending)
    this.#schedulePage()
  }

  wait(context: BusinessClockContext): Promise<void> {
    const scope = this.#scopes.get(businessClockScopeKey(context))
    if (scope === undefined) return Promise.resolve()
    return new Promise(resolve => { scope.waiters.push(resolve) })
  }

  #isEpochActive(context: BusinessClockContext): boolean {
    try {
      return this.#options.isEpochActive?.(context) ?? true
    } catch (error) {
      this.#reportError(error)
      return false
    }
  }

  #reportError(error: unknown): void {
    try {
      this.#options.onError?.(error)
    } catch {
      // A reporting failure must not interrupt page loading or worker cleanup.
    }
  }

  #schedulePage(): void {
    if (this.#closed || this.#paused || this.#pageTask !== undefined || this.#readyScopes.size === 0) return
    this.#pageTask = setImmediate(() => {
      this.#pageTask = undefined
      this.#pullPage()
      this.#startWorkers()
    })
  }

  #pullPage(): void {
    const scope = this.#readyScopes.values().next().value
    if (scope === undefined) return
    this.#readyScopes.delete(scope)

    const event = scope.latest
    const sweep = scope.sweep ??= {
      input: { businessTime: event.now, clockRevision: event.revision, context: event.context, mode: event.mode },
      priority: 'urgent',
      positions: {
        urgent: Array.from(this.#scanners)
          .filter(scanner => (scanner.lastScanned.get(scope.key) ?? -Infinity) < scanPosition(event.mode, event.revision, event.now))
          .map(scanner => ({ scanner })),
        high: [],
        routine: [],
      },
      failedKeys: new Set(),
    }
    if (!this.#isEpochActive(sweep.input.context)) {
      this.#discardInactiveScope(scope, sweep)
      this.#finishSweep(scope)
      return
    }

    const positions = sweep.positions[sweep.priority]
    const position = positions.shift()
    if (position?.scanner.active === true) this.#loadPage(scope, sweep, position)
    if (positions.length > 0) this.#readyScopes.add(scope)
    this.#finishSweep(scope)
  }

  #discardInactiveScope(scope: Scope, sweep: Sweep): void {
    scope.inactive = true
    this.#readyScopes.delete(scope)
    for (const priority of priorities) {
      sweep.positions[priority].length = 0
      this.#queues[priority] = this.#queues[priority].filter(job => {
        if (job.scope !== scope) return true
        scope.pendingKeys.delete(job.item.key)
        return false
      })
    }
    this.#queued -= scope.queued
    scope.queued = 0
    if (this.#queued <= lowWaterMark) this.#paused = false
    for (const scanner of this.#scanners) scanner.lastScanned.delete(scope.key)
  }

  #loadPage(scope: Scope, sweep: Sweep, position: ScanPosition): void {
    const { scanner, afterCursor } = position
    const limit = Math.min(pageSize, capacity - this.#queued)
    try {
      const { items, nextCursor } = scanner.list(sweep.input, limit, afterCursor)
      if (this.#closed || !scanner.active) return
      let laterPriority: DueWorkPriority | undefined
      for (const item of items) {
        if (item.priority !== sweep.priority) {
          if (priorities.indexOf(item.priority) > priorities.indexOf(sweep.priority)) {
            laterPriority = item.priority
            break
          }
          continue
        }
        if (scope.pendingKeys.has(item.key) || sweep.failedKeys.has(item.key)) continue
        this.#queues[item.priority].push({ item, scanner, scope, sweep })
        scope.pendingKeys.add(item.key)
        scope.queued += 1
        this.#queued += 1
      }
      if (this.#queued === capacity) this.#paused = true
      if (laterPriority !== undefined) {
        // Revisit this cursor in the lower-priority pass so its payloads cannot fill the queue
        // while another scanner still has higher-priority pages.
        sweep.positions[laterPriority].push(position)
      } else if (nextCursor === undefined) {
        scanner.lastScanned.set(scope.key, scanPosition(sweep.input.mode, sweep.input.clockRevision, sweep.input.businessTime))
      } else {
        sweep.positions[sweep.priority].push({ scanner, afterCursor: nextCursor })
      }
    } catch (error) {
      this.#reportError(error)
    }
  }

  #startWorkers(): void {
    while (!this.#closed && this.#running.size < workerCount) {
      const nextQueue = priorities.find(priority => this.#queues[priority].length > 0)
      if (nextQueue === undefined) break
      const job = this.#queues[nextQueue].shift()!
      job.scope.queued -= 1
      this.#queued -= 1
      const worker = Promise.resolve().then(() => this.#handle(job)).finally(() => {
        this.#running.delete(worker)
        job.scope.pendingKeys.delete(job.item.key)
        this.#finishSweep(job.scope)
        this.#startWorkers()
      })
      this.#running.add(worker)
      this.#finishSweep(job.scope)
    }
    if (this.#queued <= lowWaterMark) this.#paused = false
    this.#schedulePage()
  }

  async #handle({ item, scanner, scope, sweep }: QueuedJob): Promise<void> {
    if (this.#closed || !scanner.active || scope.inactive === true) return
    if (!this.#isEpochActive(sweep.input.context)) {
      this.#discardInactiveScope(scope, sweep)
      return
    }
    try {
      await item.run()
    } catch (error) {
      sweep.failedKeys.add(item.key)
      this.#reportError(error)
    }
  }

  #finishSweep(scope: Scope): void {
    const sweep = scope.sweep
    if (this.#closed || sweep === undefined || sweep.positions[sweep.priority].length > 0 || scope.queued > 0) return
    const laterPriority = priorities.find(priority => sweep.positions[priority].length > 0)
    if (laterPriority !== undefined) {
      sweep.priority = laterPriority
      this.#readyScopes.add(scope)
      return
    }
    if (scope.pendingKeys.size > 0) return
    if (scope.inactive !== true && (scope.latest.revision > sweep.input.clockRevision ||
      (scope.latest.mode === 'virtual' && Date.parse(scope.latest.now) > Date.parse(sweep.input.businessTime)))) {
      delete scope.sweep
      this.#readyScopes.add(scope)
      return
    }
    this.#scopes.delete(scope.key)
    for (const resolve of scope.waiters) resolve()
  }

  close(): Promise<void> {
    return this.#closePromise ??= this.#stop()
  }

  async #stop(): Promise<void> {
    this.#closed = true
    clearImmediate(this.#pageTask)
    this.#readyScopes.clear()
    for (const priority of priorities) this.#queues[priority].length = 0
    this.#queued = 0
    let timer: NodeJS.Timeout | undefined
    try {
      if (this.#running.size > 0) {
        await Promise.race([
          Promise.allSettled(this.#running),
          new Promise<void>(resolve => { timer = setTimeout(resolve, shutdownTimeoutMs) }),
        ])
      }
    } finally {
      clearTimeout(timer)
      for (const scope of this.#scopes.values()) {
        for (const resolve of scope.waiters) resolve()
      }
      this.#scopes.clear()
    }
  }
}

function scanPosition(mode: BusinessClockTickEvent['mode'], revision: number, now: string): number {
  return mode === 'virtual' ? Date.parse(now) : revision
}
