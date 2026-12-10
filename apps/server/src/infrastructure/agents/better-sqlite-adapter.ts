import type Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { isInMemorySqlitePath, openConfiguredSqliteDriver, type ClinMeshDatabase } from '../sqlite/database.ts'

const MAX_CACHED_STATEMENTS = 256

export interface BetterSqliteAdapterOptions {
  ownsDriver?: boolean
  isolatedConnection?: boolean
}

function cloneParam(value: SqliteValue): SqliteValue {
  if (value instanceof Uint8Array) {
    return Buffer.from(value)
  }
  return value
}

/**
 * Adapts a better-sqlite3 connection to chord's async SqliteDatabase contract for pi-durable.
 *
 * For file-backed WAL databases (`BetterSqliteAdapter.openForDatabase`), opens an independent
 * better-sqlite3 connection to the same SQLite file so `pi_*` tables remain co-located with HIS
 * domain tables while keeping async transaction state isolated from the main synchronous HIS
 * connection. Within `transaction()`, each write statement (`run`, `runCounted`, `exec`) is
 * immediately executed and validated inside a short synchronous `BEGIN IMMEDIATE ... ROLLBACK`
 * probe (and read-after-write queries replay pending writes in the same short rollback probe)
 * before its Promise settles, then all accepted writes are committed atomically in one synchronous
 * `BEGIN IMMEDIATE ... COMMIT` burst when the callback completes. This preserves immediate
 * `SqliteExecutor` error/return semantics while ensuring no SQLite write lock is ever held across
 * JS `await` boundaries on the single Node.js event loop.
 */
export class BetterSqliteAdapter implements SqliteDatabase {
  readonly #driver: Database.Database
  readonly #ownsDriver: boolean
  readonly isolatedConnection: boolean
  readonly #statements = new Map<string, Database.Statement>()
  #tail: Promise<void> = Promise.resolve()
  #closed = false
  #closePromise: Promise<void> | undefined

  constructor(driver: Database.Database, options: BetterSqliteAdapterOptions = {}) {
    this.#driver = driver
    this.#ownsDriver = options.ownsDriver ?? false
    this.isolatedConnection = options.isolatedConnection ?? this.#ownsDriver
  }

  static openForDatabase(database: ClinMeshDatabase, databasePath = database.databasePath): BetterSqliteAdapter {
    if (isInMemorySqlitePath(database.databasePath)) {
      return new BetterSqliteAdapter(database.driver, {
        ownsDriver: false,
        isolatedConnection: false,
      })
    }
    const driver = openConfiguredSqliteDriver(databasePath, database.busyTimeoutMs)
    return new BetterSqliteAdapter(driver, {
      ownsDriver: true,
      isolatedConnection: true,
    })
  }

  get isDriverOpen(): boolean {
    return this.#driver.open
  }

  async exec(sql: string): Promise<void> {
    return this.#enqueue(() => {
      this.#driver.exec(sql)
    })
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.#enqueue(() => {
      this.#prepare(sql).run(...params)
    })
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.#enqueue(() => Number(this.#prepare(sql).run(...params).changes))
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.#enqueue(() => this.#prepare(sql).get(...params) as T | undefined)
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.#enqueue(() => this.#prepare(sql).all(...params) as T[])
  }

  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.#enqueue(async () => {
      let active = true
      let hasDdl = false
      const pendingWrites: Array<() => void> = []

      const assertActive = () => {
        if (!active) throw new Error('SQLite transaction handle is no longer active')
      }

      const prepareStmt = (sql: string) => (hasDdl ? this.#driver.prepare(sql) : this.#prepare(sql))

      const replayInDryRun = <R>(probe: () => R): R => {
        this.#driver.exec('BEGIN IMMEDIATE')
        let probeError: unknown
        let hasProbeError = false
        let value!: R
        try {
          for (const op of pendingWrites) {
            op()
          }
          value = probe()
        } catch (error) {
          probeError = error
          hasProbeError = true
        }
        try {
          if (this.#driver.inTransaction) {
            this.#driver.exec('ROLLBACK')
          }
        } catch (rollbackError) {
          if (hasProbeError) {
            throw new AggregateError([probeError, rollbackError], 'SQLite transaction dry-run rollback failed')
          }
          throw rollbackError
        }
        if (hasProbeError) throw probeError
        return value
      }

      const txExecutor: SqliteExecutor = {
        exec: async (sql) => {
          assertActive()
          const prevHasDdl = hasDdl
          hasDdl = true
          try {
            replayInDryRun(() => {
              this.#driver.exec(sql)
            })
          } catch (error) {
            hasDdl = prevHasDdl
            throw error
          }
          pendingWrites.push(() => {
            this.#driver.exec(sql)
          })
        },
        run: async (sql, ...params) => {
          assertActive()
          const frozenParams = params.map(cloneParam)
          const execute = () => {
            prepareStmt(sql).run(...frozenParams)
          }
          replayInDryRun(execute)
          pendingWrites.push(execute)
        },
        runCounted: async (sql, ...params) => {
          assertActive()
          const frozenParams = params.map(cloneParam)
          const execute = () => Number(prepareStmt(sql).run(...frozenParams).changes)
          const changes = replayInDryRun(execute)
          pendingWrites.push(() => {
            execute()
          })
          return changes
        },
        get: async <R extends object>(sql: string, ...params: SqliteValue[]) => {
          assertActive()
          if (pendingWrites.length === 0) {
            return prepareStmt(sql).get(...params) as R | undefined
          }
          return replayInDryRun(() => prepareStmt(sql).get(...params) as R | undefined)
        },
        all: async <R extends object>(sql: string, ...params: SqliteValue[]) => {
          assertActive()
          if (pendingWrites.length === 0) {
            return prepareStmt(sql).all(...params) as R[]
          }
          return replayInDryRun(() => prepareStmt(sql).all(...params) as R[])
        },
      }

      let result: T
      try {
        result = await callback(txExecutor)
      } catch (callbackError) {
        active = false
        pendingWrites.length = 0
        throw callbackError
      }
      active = false

      if (pendingWrites.length > 0) {
        this.#driver.exec('BEGIN IMMEDIATE')
        try {
          for (const op of pendingWrites) {
            op()
          }
          this.#driver.exec('COMMIT')
        } catch (commitError) {
          try {
            if (this.#driver.inTransaction) this.#driver.exec('ROLLBACK')
          } catch (rollbackError) {
            throw new AggregateError([commitError, rollbackError], 'SQLite transaction rollback failed')
          }
          throw commitError
        } finally {
          pendingWrites.length = 0
          if (hasDdl) {
            this.#statements.clear()
          }
        }
      }

      return result
    })
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    this.#closePromise = (async () => {
      await this.#tail.catch(() => undefined)
      this.#statements.clear()
      if (this.#ownsDriver && this.#driver.open) {
        this.#driver.close()
      }
    })()
    return this.#closePromise
  }

  #enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new Error('BetterSqliteAdapter is closed'))
    }
    const result = this.#tail.then(() => {
      if (this.#closed) throw new Error('BetterSqliteAdapter is closed')
      return work()
    })
    this.#tail = result.then(() => undefined, () => undefined)
    return result
  }

  #prepare(sql: string): Database.Statement {
    let statement = this.#statements.get(sql)
    if (statement === undefined) {
      if (this.#statements.size >= MAX_CACHED_STATEMENTS) {
        const oldest = this.#statements.keys().next().value
        if (oldest !== undefined) this.#statements.delete(oldest)
      }
      statement = this.#driver.prepare(sql)
      this.#statements.set(sql, statement)
    }
    return statement
  }
}
