import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { isInMemorySqlitePath, type ClinMeshDatabase } from '../sqlite/database.ts'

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
 * connection. Within `transaction()`, pure write statements (`run`) are validated immediately and
 * flushed atomically in one synchronous `BEGIN IMMEDIATE ... COMMIT` burst (or flushed earlier if
 * a subsequent read in the same transaction needs read-your-own-writes), preventing SQLite write
 * locks from being held across JS `await` boundaries on the single Node.js event loop.
 */
export class BetterSqliteAdapter implements SqliteDatabase {
  readonly #driver: Database.Database
  readonly #ownsDriver: boolean
  readonly isolatedConnection: boolean
  readonly #statements = new Map<string, Database.Statement>()
  #tail: Promise<void> = Promise.resolve()
  #closed = false

  constructor(driver: Database.Database, options: BetterSqliteAdapterOptions = {}) {
    this.#driver = driver
    this.#ownsDriver = options.ownsDriver ?? false
    this.isolatedConnection = options.isolatedConnection ?? this.#ownsDriver
  }

  static openForDatabase(database: ClinMeshDatabase): BetterSqliteAdapter {
    if (isInMemorySqlitePath(database.databasePath)) {
      return new BetterSqliteAdapter(database.driver, {
        ownsDriver: false,
        isolatedConnection: false,
      })
    }
    const driver = new Database(database.databasePath)
    try {
      driver.pragma('foreign_keys = ON')
      driver.pragma('journal_mode = WAL')
      driver.pragma(`busy_timeout = ${database.busyTimeoutMs}`)
      return new BetterSqliteAdapter(driver, {
        ownsDriver: true,
        isolatedConnection: true,
      })
    } catch (error) {
      if (driver.open) driver.close()
      throw error
    }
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
      let txStarted = false
      const pendingWrites: Array<() => void> = []

      const assertActive = () => {
        if (!active) throw new Error('SQLite transaction handle is no longer active')
      }

      const flushBufferedWritesInTransaction = () => {
        if (!txStarted) {
          this.#driver.exec('BEGIN IMMEDIATE')
          txStarted = true
        }
        while (pendingWrites.length > 0) {
          const op = pendingWrites.shift()!
          op()
        }
      }

      const txExecutor: SqliteExecutor = {
        exec: async (sql) => {
          assertActive()
          flushBufferedWritesInTransaction()
          this.#driver.exec(sql)
        },
        run: async (sql, ...params) => {
          assertActive()
          const statement = this.#prepare(sql)
          if (txStarted) {
            statement.run(...params)
            return
          }
          const frozenParams = params.map(cloneParam)
          pendingWrites.push(() => {
            statement.run(...frozenParams)
          })
        },
        runCounted: async (sql, ...params) => {
          assertActive()
          flushBufferedWritesInTransaction()
          return Number(this.#prepare(sql).run(...params).changes)
        },
        get: async <R extends object>(sql: string, ...params: SqliteValue[]) => {
          assertActive()
          if (pendingWrites.length > 0) {
            flushBufferedWritesInTransaction()
          }
          return this.#prepare(sql).get(...params) as R | undefined
        },
        all: async <R extends object>(sql: string, ...params: SqliteValue[]) => {
          assertActive()
          if (pendingWrites.length > 0) {
            flushBufferedWritesInTransaction()
          }
          return this.#prepare(sql).all(...params) as R[]
        },
      }

      try {
        const result = await callback(txExecutor)
        active = false
        if (pendingWrites.length > 0) {
          flushBufferedWritesInTransaction()
        }
        if (txStarted) {
          this.#driver.exec('COMMIT')
        }
        return result
      } catch (callbackError) {
        active = false
        pendingWrites.length = 0
        try {
          if (txStarted && this.#driver.inTransaction) this.#driver.exec('ROLLBACK')
        } catch (rollbackError) {
          throw new AggregateError([callbackError, rollbackError], 'SQLite transaction rollback failed')
        }
        throw callbackError
      }
    })
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#tail.catch(() => undefined)
    this.#statements.clear()
    if (this.#ownsDriver && this.#driver.open) {
      this.#driver.close()
    }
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
