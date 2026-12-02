/**
 * Lazy dynamic loader for embedded `@duckdb/node-api`.
 *
 * CRITICAL INVARIANT: No static import of `@duckdb/node-api` may exist anywhere
 * in ClinMesh so Mini HIS incurs ZERO DuckDB load cost when the optional
 * `lakehouse` module is disabled.
 */

export interface DuckDbResultReaderLike {
  columnNames(): string[]
  getRowObjectsJson(): Record<string, unknown>[]
}

export type DuckDbParamValue = string | number | boolean | null

export interface DuckDbConnectionLike {
  run(sql: string, values?: readonly DuckDbParamValue[]): Promise<unknown>
  runAndReadAll(sql: string, values?: readonly DuckDbParamValue[]): Promise<DuckDbResultReaderLike>
  closeSync(): void
}

export interface DuckDbInstanceLike {
  connect(): Promise<DuckDbConnectionLike>
  closeSync(): void
}

export interface DuckDbNodeApiModule {
  readonly DuckDBInstance: {
    create(path?: string, options?: Record<string, string>): Promise<DuckDbInstanceLike>
  }
}

let cachedModule: DuckDbNodeApiModule | undefined
let loadPromise: Promise<DuckDbNodeApiModule> | undefined

/**
 * Returns true only after `@duckdb/node-api` has actually been dynamically
 * imported in this process. Used by startup/isolation verification tests.
 */
export function isDuckDbLoaded(): boolean {
  return cachedModule !== undefined
}

export async function loadDuckDbNodeApi(): Promise<DuckDbNodeApiModule> {
  if (cachedModule !== undefined) {
    return cachedModule
  }
  if (loadPromise === undefined) {
    loadPromise = (async () => {
      const loaded = (await import('@duckdb/node-api')) as unknown as Partial<DuckDbNodeApiModule>
      if (loaded.DuckDBInstance === undefined || typeof loaded.DuckDBInstance.create !== 'function') {
        throw new Error('DUCKDB_UNAVAILABLE: loaded @duckdb/node-api module is missing DuckDBInstance.create')
      }
      const typed: DuckDbNodeApiModule = {
        DuckDBInstance: loaded.DuckDBInstance,
      }
      cachedModule = typed
      return typed
    })().catch((error: unknown) => {
      loadPromise = undefined
      throw error
    })
  }
  return loadPromise
}

/**
 * Opens a short-lived embedded DuckDB instance and connection, executes `fn`,
 * and guarantees synchronous handle release in `try/finally` so Windows never
 * retains open file handles (`EBUSY`) on temp dirs or restarts.
 */
export async function withDuckDbConnection<T>(
  fn: (connection: DuckDbConnectionLike) => Promise<T>,
  options?: {
    readonly path?: string
    readonly config?: Record<string, string>
  },
): Promise<T> {
  const duckdb = await loadDuckDbNodeApi()
  const instance = await duckdb.DuckDBInstance.create(options?.path ?? ':memory:', options?.config)
  let connection: DuckDbConnectionLike | undefined
  try {
    connection = await instance.connect()
    return await fn(connection)
  } finally {
    if (connection !== undefined) {
      try {
        connection.closeSync()
      } catch {
        // Ensure instance close still runs even if connection close throws.
      }
    }
    try {
      instance.closeSync()
    } catch {
      // Best-effort cleanup on shutdown.
    }
  }
}
