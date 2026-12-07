import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  Bool,
  Float64,
  Table,
  Utf8,
  tableToIPC,
  vectorFromArray,
  type Vector,
} from 'apache-arrow'
import {
  materializeSyntheticBenchmarkResponseSchema,
  mosaicQueryResponseSchema,
  perspectiveVirtualResponseSchema,
  resolveAnalyticalQueryDatasetKey,
  type AnalyticsColumn,
  type AnalyticsDatasetTarget,
  type MaterializeSyntheticBenchmarkRequest,
  type MaterializeSyntheticBenchmarkResponse,
  type MosaicQueryRequest,
  type PerspectiveVirtualRequest,
  type PerspectiveVirtualResponse,
} from '@clinmesh/contracts/analytics'
import type {
  AnalyticalBatchQueryResponse,
  AnalyticalModelDescriptor,
  AnalyticalQueryDefinition,
  AnalyticalQueryResult,
} from '@clinmesh/contracts/applications'
import {
  clinMeshAssetManifestSchema,
  type DataClassification,
} from '@clinmesh/contracts/data-foundation'
import {
  buildDefaultDataUsagePolicy,
  type DataNature,
  type PolicyEvaluationAssetDescriptor,
} from '@clinmesh/contracts/data-policy'
import type { ProfileableDatasetFormat } from '@clinmesh/contracts/data-sources'
import type { CatalogAssetRecord, DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import {
  DataProfilerError,
  inferProfileableFormat,
} from '@clinmesh/data-foundation/data-profiler'
import {
  openClinicalLakehouseStore,
  withDuckDbConnection,
  type ClinicalLakehouseStore,
  type DuckDbParamValue,
} from '@clinmesh/data-foundation/lakehouse'
import {
  assetManifestToPolicyDescriptor,
  evaluateDataPolicy,
  inferEffectiveDataNature,
} from '@clinmesh/data-foundation/policy-evaluator'
import {
  DataSourceConnectorError,
  resolveContainedLocalFile,
} from '@clinmesh/data-foundation/source-connector'
import {
  assertSafeStorageKey,
  computeFileSha256AndSize,
  contentAddressedBlobKey,
  LocalFsBlobStore,
  openFileReadStream,
  type BlobStorePort,
} from '@clinmesh/data-foundation/storage'
import { z } from 'zod'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import {
  isBuiltInSemanticModelId,
  resolveDatasetKeyToTarget,
} from '../domain/dataset-key.ts'
import { AnalyticsError } from '../domain/errors.ts'
import { MosaicSqlGuardError, validateMosaicSandboxSql } from '../domain/mosaic-sql-guard.ts'
import {
  compilePerspectiveViewToDuckDbSql,
  evaluatePerspectiveViewInMemory,
  PerspectiveCompileError,
} from '../domain/perspective-view-compiler.ts'
import {
  compileAnalyticalQueryToDuckDbSql,
  compileAnalyticalQueryToDuckDbSqlForSpec,
  computeConsolidationKey,
  evaluateAnalyticalQueryInMemory,
  isHisLiveModelId,
  SEMANTIC_MODEL_SPECS,
  sortAnalyticalRows,
  type DynamicSemanticModelSpec,
  type HisLiveModelId,
  type SemanticModelSpec,
} from '../domain/semantic-compiler.ts'
import type {
  AnalyticsActorContext,
  AnalyticsReadPort,
  MosaicQueryExecutionResult,
  PerspectiveVirtualExecutionResult,
} from '../ports.ts'
import {
  ensureSpecialtyCohortsMaterialized,
  SPECIALTY_COHORT_TABLES,
} from './specialty-cohorts.ts'

const MAX_CACHE_ENTRIES = 256
const MAX_PERSPECTIVE_CACHE_ENTRIES = 128
const MAX_SCHEMA_CACHE_ENTRIES = 128
const DEFAULT_MAX_CONCURRENT_READS = 4
const DEFAULT_ANALYTICS_READ_TIMEOUT_MS = 15_000
const DEFAULT_MOSAIC_TIMEOUT_MS = 5_000
const GLOB_METACHAR_RE = /[*?[\]]/
const MOSAIC_PATH_LEAK_RE =
  /[A-Za-z]:[\\/][^\s"'`]+|\\\\[^\s"'`]+|\/(?:Users|home|etc|var|tmp|proc|root|opt|private|mnt|srv)\/[^\s"'`]+/gi
const NUMERIC_DUCKDB_TYPE_RE =
  /^(?:TINYINT|SMALLINT|INTEGER|INT|INT2|INT4|INT8|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|FLOAT4|FLOAT8|REAL|DOUBLE|DECIMAL|NUMERIC)/i
const BOOLEAN_DUCKDB_TYPE_RE = /^BOOL/i
const DATE_DUCKDB_TYPE_RE = /^(?:DATE|TIMESTAMP)/i

const describeRowSchema = z.object({
  column_name: z.string().min(1),
  column_type: z.string().min(1),
})

interface CachedQueryValue {
  readonly result: AnalyticalQueryResult
  readonly cachedAtMs: number
}

interface CachedPerspectiveValue {
  readonly response: PerspectiveVirtualResponse
  readonly arrowIpcBytes?: Uint8Array
  readonly cachedAtMs: number
}

export interface AnalyticsPoolStats {
  readonly maxConcurrentReads: number
  readonly activeReads: number
  readonly queuedReads: number
  readonly peakConcurrentReads: number
  readonly activeBatchWrites: number
}

/**
 * Bounded async concurrency semaphore for interactive read-only DuckDB connections.
 * Completely independent from the single-writer batch materialization queue.
 */
export class InteractiveReadSemaphore {
  readonly #maxConcurrency: number
  #active = 0
  #peakActive = 0
  readonly #waiters: Array<() => void> = []

  constructor(maxConcurrency: number) {
    this.#maxConcurrency = Math.max(1, maxConcurrency)
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#active < this.#maxConcurrency && this.#waiters.length === 0) {
      this.#active += 1
      if (this.#active > this.#peakActive) {
        this.#peakActive = this.#active
      }
    } else {
      await new Promise<void>((resolveWaiter) => {
        this.#waiters.push(resolveWaiter)
      })
      // Permit was transferred directly from a releasing task while keeping #active <= #maxConcurrency.
      if (this.#active > this.#peakActive) {
        this.#peakActive = this.#active
      }
    }
    try {
      return await task()
    } finally {
      const next = this.#waiters.shift()
      if (next !== undefined) {
        next()
      } else {
        this.#active -= 1
      }
    }
  }

  getStats(): { readonly max: number; readonly active: number; readonly queued: number; readonly peak: number } {
    return {
      max: this.#maxConcurrency,
      active: this.#active,
      queued: this.#waiters.length,
      peak: this.#peakActive,
    }
  }
}

function normalizeDuckDbValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') {
    const num = Number(value)
    return Number.isSafeInteger(num) ? num : value.toString()
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  return String(value)
}

function escapeSqlStringLiteral(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function toDuckDbPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

function buildDuckDbReaderSql(format: ProfileableDatasetFormat, realFilePath: string): string {
  const pathLiteral = escapeSqlStringLiteral(toDuckDbPath(realFilePath))
  switch (format) {
    case 'parquet':
      return `read_parquet(${pathLiteral})`
    case 'csv':
      return `read_csv_auto(${pathLiteral}, HEADER=true)`
    case 'csv.gz':
    case 'gzip':
      return `read_csv_auto(${pathLiteral}, HEADER=true, compression='gzip')`
    case 'tsv':
      return `read_csv_auto(${pathLiteral}, DELIM='\t', HEADER=true)`
    case 'json':
      return `read_json_auto(${pathLiteral})`
    case 'ndjson':
    case 'jsonl':
      return `read_json_auto(${pathLiteral}, format='newline_delimited')`
  }
}

function mapDuckDbTypeToAnalyticsColumnType(duckdbType: string): AnalyticsColumn['type'] {
  if (NUMERIC_DUCKDB_TYPE_RE.test(duckdbType)) return 'number'
  if (BOOLEAN_DUCKDB_TYPE_RE.test(duckdbType)) return 'boolean'
  if (DATE_DUCKDB_TYPE_RE.test(duckdbType)) return 'date'
  return 'string'
}

function inferColumnTypeFromValues(values: readonly (string | number | boolean | null)[]): AnalyticsColumn['type'] {
  let sawNum = false
  let sawBool = false
  let sawStr = false
  for (const v of values) {
    if (v === null) continue
    if (typeof v === 'number') sawNum = true
    else if (typeof v === 'boolean') sawBool = true
    else sawStr = true
  }
  if (sawNum && !sawBool && !sawStr) return 'number'
  if (sawBool && !sawNum && !sawStr) return 'boolean'
  return 'string'
}

function isInterruptibleConnection(conn: unknown): conn is { interrupt(): void } {
  return typeof conn === 'object'
    && conn !== null
    && 'interrupt' in conn
    && typeof conn.interrupt === 'function'
}

interface ExtractStatementsConnectionLike {
  extractStatements(sql: string): Promise<{ readonly count: number }>
}

function hasExtractStatements(conn: unknown): conn is ExtractStatementsConnectionLike {
  return typeof conn === 'object'
    && conn !== null
    && 'extractStatements' in conn
    && typeof conn.extractStatements === 'function'
}

interface GetTableNamesConnectionLike {
  getTableNames(query: string, qualified: boolean): readonly string[] | Promise<readonly string[]>
}

function hasGetTableNames(conn: unknown): conn is GetTableNamesConnectionLike {
  return typeof conn === 'object'
    && conn !== null
    && 'getTableNames' in conn
    && typeof conn.getTableNames === 'function'
}

function isAllowedDuckDbQualifiedTableRef(qualifiedRef: string): boolean {
  const lower = qualifiedRef.trim().toLowerCase()
  return lower === 'dataset' || lower.startsWith('dataset as ')
}

async function runWithConnectionTimeout<T>(
  connection: unknown,
  timeoutMs: number,
  timeoutCode: string,
  timeoutLabel: string,
  fn: () => Promise<T>,
): Promise<T> {
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    if (isInterruptibleConnection(connection)) {
      connection.interrupt()
    }
  }, timeoutMs)
  try {
    return await fn()
  } catch (error) {
    if (timedOut) {
      throw new AnalyticsError(
        timeoutCode,
        `${timeoutLabel} exceeded ${timeoutMs}ms execution limit and was interrupted.`,
        408,
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function sanitizeMosaicUserSqlMessage(rawMsg: string): string {
  const firstLine = rawMsg
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? 'Invalid SQL query.'
  const stripped = firstLine
    .replace(MOSAIC_PATH_LEAK_RE, '<path>')
    .replace(/\bAS\s+_cm_mosaic\b/gi, '')
    .replace(/_cm_mosaic/gi, 'query')
    .replace(/\s+/g, ' ')
    .trim()
  return (stripped.length > 0 ? stripped : 'Invalid SQL query.').slice(0, 240)
}

function sanitizeMosaicExecutionError(
  error: unknown,
  timedOut: boolean,
  timeoutMs: number,
): never {
  if (timedOut) {
    throw new AnalyticsError(
      'MOSAIC_QUERY_TIMEOUT',
      `Mosaic sandbox query exceeded ${timeoutMs}ms execution limit and was interrupted.`,
      408,
    )
  }
  if (error instanceof AnalyticsError) {
    throw error
  }
  const rawMsg = error instanceof Error ? error.message : String(error)
  if (/Permission Error|external access|file system|enable_external_access/i.test(rawMsg)) {
    throw new AnalyticsError(
      'MOSAIC_SANDBOX_VIOLATION',
      'Query blocked by read-only Mosaic sandbox',
      403,
    )
  }
  if (/Out of Memory|memory limit|failed to allocate/i.test(rawMsg)) {
    throw new AnalyticsError(
      'MOSAIC_RESOURCE_LIMIT',
      'Query exceeded Mosaic sandbox memory limit',
      422,
    )
  }
  if (/Binder Error|Parser Error|Conversion Error|Catalog Error/i.test(rawMsg)) {
    throw new AnalyticsError(
      'MOSAIC_QUERY_INVALID',
      sanitizeMosaicUserSqlMessage(rawMsg),
      400,
    )
  }
  throw error
}

function resolveBlobStoreRootDir(blobStore: BlobStorePort | undefined, fallbackDir: string): string {
  if (blobStore instanceof LocalFsBlobStore) {
    return blobStore.rootDir
  }
  return fallbackDir
}

function rowsToColumnarRecord(
  schema: readonly AnalyticsColumn[],
  rows: readonly Readonly<Record<string, string | number | boolean | null>>[],
): Record<string, Array<string | number | boolean | null>> {
  const columns: Record<string, Array<string | number | boolean | null>> = {}
  for (const col of schema) {
    columns[col.name] = rows.map(row => row[col.name] ?? null)
  }
  return columns
}

/**
 * Encodes columnar analytics data into an Apache Arrow IPC stream (`Uint8Array`).
 * Supports empty result sets and nullable numeric/boolean/string columns with zero `as` casts.
 */
export function encodeColumnsToArrowIpc(
  schema: readonly AnalyticsColumn[],
  columns: Readonly<Record<string, readonly (string | number | boolean | null)[]>>,
): Uint8Array {
  if (schema.length === 0) {
    return tableToIPC(new Table(), 'stream')
  }
  const vectors: Record<string, Vector> = {}
  for (const col of schema) {
    const raw = columns[col.name] ?? []
    if (col.type === 'number') {
      const nums: Array<number | null> = raw.map(v => (typeof v === 'number' && Number.isFinite(v) ? v : null))
      vectors[col.name] = vectorFromArray(nums, new Float64())
    } else if (col.type === 'boolean') {
      const bools: Array<boolean | null> = raw.map(v => (typeof v === 'boolean' ? v : null))
      vectors[col.name] = vectorFromArray(bools, new Bool())
    } else {
      const strs: Array<string | null> = raw.map(v => (v === null || v === undefined ? null : String(v)))
      vectors[col.name] = vectorFromArray(strs, new Utf8())
    }
  }
  return tableToIPC(new Table(vectors), 'stream')
}

export function encodeRowsToArrowIpc(
  schema: readonly AnalyticsColumn[],
  rows: readonly Readonly<Record<string, string | number | boolean | null>>[],
): Uint8Array {
  return encodeColumnsToArrowIpc(schema, rowsToColumnarRecord(schema, rows))
}

export function encodeRowsToArrowIpcBase64(
  schema: readonly AnalyticsColumn[],
  rows: readonly Readonly<Record<string, string | number | boolean | null>>[],
): string {
  return Buffer.from(encodeRowsToArrowIpc(schema, rows)).toString('base64')
}

export interface AnalyticsQueryEngineOptions {
  readonly runtimeDataDir: string
  readonly dataDir?: string | undefined
  readonly catalogStore?: DataCatalogStore | undefined
  readonly blobStore?: BlobStorePort | undefined
  readonly dataGovernance?: Pick<DataGovernancePort, 'evaluatePolicy' | 'catalog' | 'blobStore' | 'dataDir' | 'runtimeDataDir'> | undefined
  readonly readPort: AnalyticsReadPort
  readonly protectedPaths?: readonly string[] | undefined
  readonly maxConcurrentReads?: number | undefined
  readonly readTimeoutMs?: number | undefined
  readonly mosaicTimeoutMs?: number | undefined
}

type ResolvedDatasetTarget =
  | {
      readonly kind: 'his-live-view'
      readonly datasetKey: string
      readonly modelId: HisLiveModelId
      readonly spec: SemanticModelSpec
      readonly nature: DataNature
      readonly classification: DataClassification
      readonly snapshotKey: string
      readonly schema: readonly AnalyticsColumn[]
    }
  | {
      readonly kind: 'local-file'
      readonly datasetKey: string
      readonly filePath: string
      readonly format: ProfileableDatasetFormat
      readonly nature: DataNature
      readonly classification: DataClassification
      readonly snapshotKey: string
      readonly knownSchema?: readonly AnalyticsColumn[]
    }

const SYNTHETIC_BENCHMARK_COLUMNS: readonly AnalyticsColumn[] = [
  { name: 'patient_idx', type: 'number', label: '样本序号' },
  { name: 'department', type: 'string', label: '科室' },
  { name: 'age_years', type: 'number', label: '年龄' },
  { name: 'hba1c', type: 'number', label: 'HbA1c (%)' },
  { name: 'egfr', type: 'number', label: 'eGFR' },
  { name: 'systolic_bp', type: 'number', label: '收缩压 (mmHg)' },
  { name: 'risk_score', type: 'number', label: '风险评分' },
  { name: 'visit_month', type: 'string', label: '就诊月份' },
]

/**
 * Shared DuckDB Neo Analytics Query Engine (L3 `analytics` module).
 *
 * Key architecture properties:
 * - **Read/Write Separation**: Bounded concurrent interactive read semaphore (`maxConcurrentReads`)
 *   runs isolated `:memory:` DuckDB read connections in parallel without waiting behind the
 *   single-writer serialized batch materialization queue.
 * - **Monotonic Watermark Cache**: Live HIS views compute cache keys from SQLite watermark metadata
 *   (`COUNT`, `SUM(version_id)`, `MAX(last_updated)`) so cache hits skip reading/parsing FHIR JSON.
 * - **Perspective Virtual Server**: Compiles structured `PerspectiveViewConfig` to parameterized DuckDB SQL
 *   and outputs columnar JSON or Apache Arrow IPC stream.
 * - **Isolated Single-Snapshot Mosaic Sandbox**: Enforces Policy Gateway, symlink/SQLite/glob path containment,
 *   isolated `:memory:` DuckDB (`memory_limit=256MB`, `threads=1`, extensions disabled, `enable_external_access=false`,
 *   `lock_configuration=true`), strict `validateMosaicSandboxSql`, and 5,000ms `conn.interrupt()` timeout.
 */
export class AnalyticsQueryEngine {
  readonly #runtimeDataDir: string
  readonly #dataDir: string | undefined
  readonly #lakeRootDir: string
  readonly #blobRootDir: string
  readonly #sourcesCacheDir: string
  readonly #stagingDir: string
  readonly #catalogStore: DataCatalogStore | undefined
  readonly #blobStore: BlobStorePort
  readonly #dataGovernance: AnalyticsQueryEngineOptions['dataGovernance']
  readonly #readPort: AnalyticsReadPort
  readonly #protectedPaths: readonly string[]
  readonly #readPool: InteractiveReadSemaphore
  readonly #readTimeoutMs: number
  readonly #mosaicTimeoutMs: number

  readonly #cache = new Map<string, CachedQueryValue>()
  readonly #perspectiveCache = new Map<string, CachedPerspectiveValue>()
  readonly #fileSchemaCache = new Map<string, readonly AnalyticsColumn[]>()
  readonly #snapshotSourceModes = new Map<string, 'downloaded-open-dataset' | 'calibrated-synthetic' | 'cached-snapshot'>()

  #batchWriteQueue: Promise<unknown> = Promise.resolve()
  #activeBatchWrites = 0
  #store: ClinicalLakehouseStore | null = null
  #cohortsReadyPromise: Promise<void> | null = null

  constructor(options: AnalyticsQueryEngineOptions) {
    this.#runtimeDataDir = resolve(options.runtimeDataDir)
    this.#dataDir = options.dataDir !== undefined
      ? resolve(options.dataDir)
      : options.dataGovernance?.dataDir !== undefined
        ? resolve(options.dataGovernance.dataDir)
        : undefined
    this.#lakeRootDir = join(this.#runtimeDataDir, 'lake')
    const defaultBlobDir = join(this.#runtimeDataDir, 'blobs')
    const suppliedBlobStore = options.blobStore ?? options.dataGovernance?.blobStore
    this.#blobRootDir = resolve(resolveBlobStoreRootDir(suppliedBlobStore, defaultBlobDir))
    this.#blobStore = suppliedBlobStore ?? new LocalFsBlobStore(this.#blobRootDir)
    this.#sourcesCacheDir = join(this.#runtimeDataDir, 'specialty-sources')
    this.#stagingDir = join(this.#runtimeDataDir, 'analytics-staging')
    this.#catalogStore = options.catalogStore ?? options.dataGovernance?.catalog
    this.#dataGovernance = options.dataGovernance
    this.#readPort = options.readPort
    const defaultProtectedPaths = [
      resolve(this.#runtimeDataDir, 'remote-credentials.json'),
      resolve(this.#runtimeDataDir, 'runtime-assembly.json'),
      resolve(this.#runtimeDataDir, 'research-secrets.json'),
    ]
    const callerProtectedPaths = (options.protectedPaths ?? [])
      .filter(p => p.trim().length > 0 && p !== ':memory:')
      .map(p => resolve(p))
    this.#protectedPaths = [...new Set([...defaultProtectedPaths, ...callerProtectedPaths])]
    this.#readPool = new InteractiveReadSemaphore(options.maxConcurrentReads ?? DEFAULT_MAX_CONCURRENT_READS)
    this.#readTimeoutMs = options.readTimeoutMs ?? DEFAULT_ANALYTICS_READ_TIMEOUT_MS
    this.#mosaicTimeoutMs = options.mosaicTimeoutMs ?? DEFAULT_MOSAIC_TIMEOUT_MS
  }

  getPoolStats(): AnalyticsPoolStats {
    const readStats = this.#readPool.getStats()
    return {
      maxConcurrentReads: readStats.max,
      activeReads: readStats.active,
      queuedReads: readStats.queued,
      peakConcurrentReads: readStats.peak,
      activeBatchWrites: this.#activeBatchWrites,
    }
  }

  /**
   * Single-writer serialized queue for DuckLake cohort materialization & synthetic benchmark writes.
   * Never shares permits with interactive reads.
   */
  #enqueueBatchWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#batchWriteQueue.then(async () => {
      this.#activeBatchWrites += 1
      try {
        return await task()
      } finally {
        this.#activeBatchWrites -= 1
      }
    }, async () => {
      this.#activeBatchWrites += 1
      try {
        return await task()
      } finally {
        this.#activeBatchWrites -= 1
      }
    })
    this.#batchWriteQueue = run.then(() => undefined, () => undefined)
    return run
  }

  #ensureStore(): ClinicalLakehouseStore {
    if (this.#store === null) {
      this.#store = openClinicalLakehouseStore({
        lakeRootDir: this.#lakeRootDir,
        blobStore: this.#blobStore,
        ...(this.#catalogStore !== undefined ? { dataCatalog: this.#catalogStore } : {}),
      })
    }
    return this.#store
  }

  async ensureSpecialtyCohortsReady(options?: {
    readonly allowNetworkFetch?: boolean
    readonly forceRefresh?: boolean
    readonly fetchImpl?: typeof fetch
  }): Promise<void> {
    if (!options?.forceRefresh && !options?.allowNetworkFetch && this.#cohortsReadyPromise !== null) {
      return this.#cohortsReadyPromise
    }
    const work = this.#enqueueBatchWrite(async () => {
      const store = this.#ensureStore()
      const materialized = await ensureSpecialtyCohortsMaterialized(store, {
        sourcesCacheDir: this.#sourcesCacheDir,
        ...(options?.allowNetworkFetch !== undefined ? { allowNetworkFetch: options.allowNetworkFetch } : {}),
        ...(options?.forceRefresh !== undefined ? { forceRefresh: options.forceRefresh } : {}),
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      })
      for (const item of materialized) {
        this.#snapshotSourceModes.set(item.tableName, item.sourceMode)
      }
    })
    if (!options?.forceRefresh && !options?.allowNetworkFetch) {
      this.#cohortsReadyPromise = work
    }
    try {
      await work
    } catch (error) {
      if (this.#cohortsReadyPromise === work) {
        this.#cohortsReadyPromise = null
      }
      throw error
    }
  }

  async listModels(actor: AnalyticsActorContext): Promise<AnalyticalModelDescriptor[]> {
    await this.ensureSpecialtyCohortsReady()
    const store = this.#ensureStore()
    const descriptors: AnalyticalModelDescriptor[] = []

    for (const spec of Object.values(SEMANTIC_MODEL_SPECS)) {
      if (spec.sourceKind === 'his-live-view' && isHisLiveModelId(spec.id)) {
        let rowCount: number
        let snapshotId: string
        if (this.#readPort.getHisModelWatermark !== undefined) {
          const wm = this.#readPort.getHisModelWatermark(
            { workspaceId: actor.workspaceId, epoch: actor.epoch },
            spec.id,
          )
          rowCount = wm.rowCount
          snapshotId = `${actor.workspaceId}:${actor.epoch}:wm:${wm.rowCount}:${wm.sumVersion}`
        } else {
          const rows = this.#readPort.readHisModelRows(
            { workspaceId: actor.workspaceId, epoch: actor.epoch },
            spec.id,
          )
          rowCount = rows.length
          snapshotId = `${actor.workspaceId}:${actor.epoch}:live`
        }
        descriptors.push({
          id: spec.id,
          title: spec.title,
          description: spec.description,
          sourceKind: spec.sourceKind,
          grain: spec.grain,
          classification: spec.classification,
          license: spec.license,
          attribution: spec.attribution,
          available: true,
          rowCount,
          snapshotId,
          columns: [...spec.columns],
        })
      } else {
        const snap = store.getSnapshot(spec.tableName)
        descriptors.push({
          id: spec.id,
          title: spec.title,
          description: spec.description,
          sourceKind: spec.sourceKind,
          grain: spec.grain,
          classification: spec.classification,
          license: spec.license,
          attribution: spec.attribution,
          available: snap !== undefined,
          rowCount: snap?.rowCount ?? 0,
          snapshotId: snap ? `${snap.tableName}@v${snap.snapshotVersion}:${snap.parquetSha256.slice(0, 12)}` : 'unmaterialized',
          columns: [...spec.columns],
        })
      }
    }
    return descriptors
  }

  #buildCacheKey(
    actor: AnalyticsActorContext,
    snapshotId: string,
    canonicalQueryKey: string,
    includeProfile: boolean,
  ): string {
    const hash = createHash('sha256')
      .update(JSON.stringify({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        roleCode: actor.roleCode,
        snapshotId,
        canonicalQueryKey,
        includeProfile,
      }))
      .digest('hex')
      .slice(0, 24)
    return `snap:${snapshotId}:r:${actor.roleCode}:q:${hash}`
  }

  #putCache(key: string, result: AnalyticalQueryResult): void {
    if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.#cache.keys().next().value
      if (oldestKey !== undefined) this.#cache.delete(oldestKey)
    }
    this.#cache.set(key, { result, cachedAtMs: Date.now() })
  }

  #putPerspectiveCache(key: string, value: CachedPerspectiveValue): void {
    if (this.#perspectiveCache.size >= MAX_PERSPECTIVE_CACHE_ENTRIES) {
      const oldestKey = this.#perspectiveCache.keys().next().value
      if (oldestKey !== undefined) this.#perspectiveCache.delete(oldestKey)
    }
    this.#perspectiveCache.set(key, value)
  }

  #putFileSchemaCache(key: string, schema: readonly AnalyticsColumn[]): void {
    if (this.#fileSchemaCache.size >= MAX_SCHEMA_CACHE_ENTRIES) {
      const oldestKey = this.#fileSchemaCache.keys().next().value
      if (oldestKey !== undefined) this.#fileSchemaCache.delete(oldestKey)
    }
    this.#fileSchemaCache.set(key, schema)
  }

  async executeBatch(
    actor: AnalyticsActorContext,
    queries: readonly AnalyticalQueryDefinition[],
    includeProfile = false,
  ): Promise<AnalyticalBatchQueryResponse> {
    const batchStarted = performance.now()
    const resolvedKeys = queries.map(q => resolveAnalyticalQueryDatasetKey(q))
    const needsDuckDb = resolvedKeys.some(
      key => isBuiltInSemanticModelId(key) && SEMANTIC_MODEL_SPECS[key].sourceKind === 'duckdb-lakehouse-cohort',
    )
    if (needsDuckDb) {
      await this.ensureSpecialtyCohortsReady()
    }

    // Resolve each distinct dataset key (built-in model or Data Catalog asset) + enforce Policy Gateway BEFORE cache/scan
    interface ResolvedBatchSource {
      readonly datasetKey: string
      readonly spec: DynamicSemanticModelSpec
      readonly snapshotId: string
      readonly localFile?: { readonly filePath: string; readonly format: ProfileableDatasetFormat } | undefined
    }
    const sourceByKey = new Map<string, ResolvedBatchSource>()
    for (const key of new Set(resolvedKeys)) {
      if (isBuiltInSemanticModelId(key)) {
        const spec = SEMANTIC_MODEL_SPECS[key]
        this.#assertSemanticModelPolicyAllowed(actor, spec)
        sourceByKey.set(key, {
          datasetKey: key,
          spec,
          snapshotId: this.#resolveSnapshotId(actor, spec),
        })
      } else {
        const target = resolveDatasetKeyToTarget(key)
        const resolvedTarget = await this.#resolveDatasetTarget(actor, target)
        if (resolvedTarget.kind === 'his-live-view') {
          sourceByKey.set(key, {
            datasetKey: resolvedTarget.datasetKey,
            spec: resolvedTarget.spec,
            snapshotId: resolvedTarget.snapshotKey,
          })
        } else {
          const schema = resolvedTarget.knownSchema
            ?? (await this.#inspectLocalFileSchema(
              resolvedTarget.filePath,
              resolvedTarget.format,
              resolvedTarget.snapshotKey,
            ))
          const catalogAsset = target.assetId
            ? this.#catalogStore?.getAsset(target.assetId, target.version)
            : undefined
          const rawLicense = catalogAsset?.manifest.license
          const resolvedLicense = typeof rawLicense === 'string'
            ? rawLicense
            : (rawLicense?.id ?? 'ClinMesh Zone 2 Catalog Asset')
          const resolvedAttribution = (typeof rawLicense === 'object' && rawLicense !== null && rawLicense.attribution)
            ? rawLicense.attribution
            : resolvedTarget.datasetKey
          const dynamicSpec: DynamicSemanticModelSpec = {
            id: resolvedTarget.datasetKey,
            title: catalogAsset?.manifest.title ?? resolvedTarget.datasetKey,
            sourceKind: 'catalog-asset',
            tableName: resolvedTarget.datasetKey,
            classification: resolvedTarget.classification,
            nature: resolvedTarget.nature,
            license: resolvedLicense,
            attribution: resolvedAttribution,
            columns: schema.map(c => ({
              name: c.name,
              type: c.type,
              label: c.label ?? c.name,
              isDimension: c.type !== 'number',
              isMetric: c.type === 'number',
            })),
          }
          sourceByKey.set(key, {
            datasetKey: resolvedTarget.datasetKey,
            spec: dynamicSpec,
            snapshotId: resolvedTarget.snapshotKey,
            localFile: {
              filePath: resolvedTarget.filePath,
              format: resolvedTarget.format,
            },
          })
        }
      }
    }

    const results: Record<string, AnalyticalQueryResult> = {}
    let physicalScans = 0
    let cacheHits = 0

    interface PendingQuery {
      readonly query: AnalyticalQueryDefinition
      readonly datasetKey: string
      readonly spec: DynamicSemanticModelSpec
      readonly snapshotId: string
      readonly cacheKey: string
      readonly canonicalKey: string
      readonly localFile?: { readonly filePath: string; readonly format: ProfileableDatasetFormat } | undefined
    }
    const misses: PendingQuery[] = []

    for (let i = 0; i < queries.length; i += 1) {
      const query = queries[i]!
      const key = resolvedKeys[i]!
      const resolved = sourceByKey.get(key)!
      const compiled = compileAnalyticalQueryToDuckDbSqlForSpec(query, resolved.spec)
      const cacheKey = this.#buildCacheKey(actor, resolved.snapshotId, compiled.canonicalKey, includeProfile)
      const cached = this.#cache.get(cacheKey)
      if (cached !== undefined) {
        cacheHits += 1
        results[query.id] = {
          ...cached.result,
          queryId: query.id,
          profile: {
            ...cached.result.profile,
            cacheHit: true,
          },
        }
      } else {
        misses.push({
          query,
          datasetKey: resolved.datasetKey,
          spec: resolved.spec,
          snapshotId: resolved.snapshotId,
          cacheKey,
          canonicalKey: compiled.canonicalKey,
          localFile: resolved.localFile,
        })
      }
    }

    const consolidationGroups = new Map<string, PendingQuery[]>()
    const standalone: PendingQuery[] = []
    for (const item of misses) {
      const key = item.spec.sourceKind === 'duckdb-lakehouse-cohort' || item.spec.sourceKind === 'catalog-asset'
        ? computeConsolidationKey(item.query)
        : null
      if (key === null) {
        standalone.push(item)
      } else {
        const list = consolidationGroups.get(key)
        if (list !== undefined) list.push(item)
        else consolidationGroups.set(key, [item])
      }
    }

    // Run standalone queries & consolidated DuckDB groups concurrently through bounded interactive read pool
    const standaloneTasks = standalone.map(async (item) => {
      physicalScans += 1
      if (item.spec.sourceKind === 'his-live-view') {
        const single = this.#executeHisLiveQuery(
          actor,
          item.query,
          item.spec as SemanticModelSpec,
          item.snapshotId,
          item.cacheKey,
          includeProfile,
        )
        results[item.query.id] = single
        this.#putCache(item.cacheKey, single)
        return
      }
      const groupResults = await this.#executeDuckDbGroup(actor, [item], includeProfile)
      const single = groupResults[0]!
      results[item.query.id] = single
      this.#putCache(item.cacheKey, single)
    })

    const groupTasks = [...consolidationGroups.values()].map(async (group) => {
      physicalScans += 1
      const groupResults = await this.#executeDuckDbGroup(actor, group, includeProfile)
      for (let i = 0; i < group.length; i += 1) {
        const item = group[i]!
        const res = groupResults[i]!
        results[item.query.id] = res
        this.#putCache(item.cacheKey, res)
      }
    })

    await Promise.all([...standaloneTasks, ...groupTasks])

    return {
      results,
      totalDurationMs: Number((performance.now() - batchStarted).toFixed(2)),
      physicalScans,
      requestedQueries: queries.length,
      cacheHits,
    }
  }

  #resolveLineageMetadata(spec: SemanticModelSpec): {
    readonly classification: 'synthetic' | 'public-deidentified'
    readonly nature: DataNature
    readonly license: string
    readonly attribution: string
  } {
    if (spec.sourceKind === 'his-live-view') {
      return {
        classification: spec.classification,
        nature: 'simulated',
        license: spec.license,
        attribution: spec.attribution,
      }
    }
    const mode = this.#snapshotSourceModes.get(spec.tableName)
    const catalogAsset = this.#catalogStore?.getAsset(`lakehouse.${spec.tableName}`)
    const nature = catalogAsset?.manifest.nature

    if (nature === 'mixed' && mode !== 'calibrated-synthetic') {
      return {
        classification: 'synthetic',
        nature: 'mixed',
        license: spec.license,
        attribution: spec.attribution,
      }
    }

    const isOfflineSynthetic = mode === 'calibrated-synthetic'
      || nature === 'simulated'
      || (nature === undefined && catalogAsset?.manifest.classification === 'synthetic')
    if (isOfflineSynthetic) {
      return {
        classification: 'synthetic',
        nature: 'simulated',
        license: 'CC0-1.0 / ClinMesh Calibrated Offline Synthetic Cohort',
        attribution: `${spec.title}（离线合成校准回退队列，未联网拉取外部源件；Zone 2 DuckLake Parquet）`,
      }
    }
    return {
      classification: spec.classification,
      nature: nature ?? inferEffectiveDataNature({ classification: spec.classification }),
      license: spec.license,
      attribution: spec.attribution,
    }
  }

  #resolveSnapshotId(actor: AnalyticsActorContext, spec: SemanticModelSpec): string {
    if (spec.sourceKind === 'his-live-view' && isHisLiveModelId(spec.id)) {
      if (this.#readPort.getHisModelWatermark !== undefined) {
        const wm = this.#readPort.getHisModelWatermark(
          { workspaceId: actor.workspaceId, epoch: actor.epoch },
          spec.id,
        )
        return `${actor.workspaceId}:${actor.epoch}:wm:${wm.rowCount}:${wm.totalRows}:${wm.sumVersion}:${wm.maxUpdated}`
      }
      const rows = this.#readPort.readHisModelRows(
        { workspaceId: actor.workspaceId, epoch: actor.epoch },
        spec.id,
      )
      const contentHash = createHash('sha256')
        .update(JSON.stringify(rows))
        .digest('hex')
        .slice(0, 12)
      return `${actor.workspaceId}:${actor.epoch}:n${rows.length}:${contentHash}`
    }
    const snap = this.#ensureStore().getSnapshot(spec.tableName)
    return snap ? `${snap.tableName}@v${snap.snapshotVersion}:${snap.parquetSha256.slice(0, 12)}` : 'empty'
  }

  #executeHisLiveQuery(
    actor: AnalyticsActorContext,
    query: AnalyticalQueryDefinition,
    spec: SemanticModelSpec,
    snapshotId: string,
    cacheKey: string,
    includeProfile: boolean,
  ): AnalyticalQueryResult {
    const started = performance.now()
    const compiled = compileAnalyticalQueryToDuckDbSql(query)
    if (!isHisLiveModelId(spec.id)) {
      throw new AnalyticsError('INVALID_MODEL', `Unknown HIS live model "${spec.id}".`, 400)
    }
    const rawRows = this.#readPort.readHisModelRows(
      { workspaceId: actor.workspaceId, epoch: actor.epoch },
      spec.id,
    )
    const evaluated = evaluateAnalyticalQueryInMemory(query, rawRows)
    const durationMs = Number((performance.now() - started).toFixed(2))
    return {
      queryId: query.id,
      columns: [...evaluated.columns],
      rows: [...evaluated.rows],
      lineage: {
        model: spec.id,
        sourceKind: spec.sourceKind,
        tableName: spec.tableName,
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        snapshotId,
        classification: spec.classification,
        license: spec.license,
        attribution: spec.attribution,
        executedAt: new Date().toISOString(),
      },
      profile: {
        durationMs,
        cacheHit: false,
        cacheKey,
        consolidatedGroupSize: 1,
        sampleSizeN: evaluated.sampleSizeN,
        returnedRowCount: evaluated.rows.length,
        missingCounts: evaluated.missingCounts,
        compiledSqlPreview: compiled.sql,
        ...(includeProfile ? { explainPlan: `LIVE_HIS_IN_MEMORY_SCAN(${spec.tableName}, rows=${rawRows.length})` } : {}),
      },
    }
  }

  async #executeDuckDbGroup(
    actor: AnalyticsActorContext,
    group: readonly {
      readonly query: AnalyticalQueryDefinition
      readonly datasetKey: string
      readonly spec: DynamicSemanticModelSpec
      readonly snapshotId: string
      readonly cacheKey: string
      readonly localFile?: { readonly filePath: string; readonly format: ProfileableDatasetFormat } | undefined
    }[],
    includeProfile: boolean,
  ): Promise<AnalyticalQueryResult[]> {
    const first = group[0]!
    const spec = first.spec
    let sourceReaderSql: string
    if (first.localFile !== undefined) {
      sourceReaderSql = buildDuckDbReaderSql(first.localFile.format, first.localFile.filePath)
    } else {
      const store = this.#ensureStore()
      const snapshot = store.getSnapshot(spec.tableName)
      if (snapshot === undefined) {
        throw new AnalyticsError(
          'DATASET_UNAVAILABLE',
          `DuckLake specialty cohort snapshot "${spec.tableName}" is unavailable.`,
          404,
        )
      }
      const parquetPath = await store.resolveVerifiedParquetPath(snapshot)
      sourceReaderSql = `read_parquet(${escapeSqlStringLiteral(toDuckDbPath(parquetPath))})`
    }

    return this.#readPool.run(async () => {
      const started = performance.now()
      return withDuckDbConnection(async (connection) =>
        runWithConnectionTimeout(
          connection,
          this.#readTimeoutMs,
          'ANALYTICS_QUERY_TIMEOUT',
          'Semantic analytical query',
          async () => {
            await connection.run(`CREATE TEMP TABLE __cm_source AS SELECT * FROM ${sourceReaderSql}`)
            await connection.run('SET enable_external_access = false')
            await connection.run('SET lock_configuration = true')

            const firstCompiled = compileAnalyticalQueryToDuckDbSqlForSpec(first.query, spec)
            const countReader = await connection.runAndReadAll('SELECT COUNT(*) AS n FROM __cm_source')
            const totalN = Number(countReader.getRowObjectsJson()[0]?.n ?? 0)

            const missingCounts: Record<string, number> = {}
            const nullColumns = spec.columns.slice(0, 64)
            if (nullColumns.length > 0) {
              const nullExprs = nullColumns
                .map(c => `SUM(CASE WHEN "${c.name.replaceAll('"', '""')}" IS NULL THEN 1 ELSE 0 END) AS "${c.name.replaceAll('"', '""')}"`)
                .join(', ')
              const nullReader = await connection.runAndReadAll(`SELECT ${nullExprs} FROM __cm_source`)
              const nullRow = nullReader.getRowObjectsJson()[0] ?? {}
              for (const col of nullColumns) {
                const cnt = Number(nullRow[col.name] ?? 0)
                if (cnt > 0) missingCounts[col.name] = cnt
              }
            }

            const lineageMeta = spec.sourceKind === 'catalog-asset'
              ? {
                  classification: spec.classification,
                  // Never silently promote missing catalog nature to 'observed'
                  nature: spec.nature ?? 'reference',
                  license: spec.license,
                  attribution: spec.attribution,
                }
              : this.#resolveLineageMetadata(spec as SemanticModelSpec)

            if (group.length > 1) {
              const measureAliases = new Map<string, { alias: string; measure: AnalyticalQueryDefinition['measures'][number] }>()
              const mergedMeasures: AnalyticalQueryDefinition['measures'][number][] = []
              const queryMeasureMap: Array<Map<string, string>> = []

              for (const item of group) {
                const localMap = new Map<string, string>()
                for (const m of item.query.measures) {
                  const sig = JSON.stringify({ ...m, id: '' })
                  const existing = measureAliases.get(sig)
                  if (existing !== undefined) {
                    localMap.set(m.id, existing.alias)
                  } else {
                    const alias = `m_${mergedMeasures.length}`
                    const renamed = { ...m, id: alias }
                    measureAliases.set(sig, { alias, measure: renamed })
                    mergedMeasures.push(renamed)
                    localMap.set(m.id, alias)
                  }
                }
                queryMeasureMap.push(localMap)
              }

              const mergedQuery: AnalyticalQueryDefinition = {
                id: 'consolidated_scan',
                title: 'Consolidated Scan',
                ...(first.query.model ? { model: first.query.model } : {}),
                ...(first.query.datasetKey ? { datasetKey: first.query.datasetKey } : {}),
                dimensions: first.query.dimensions,
                measures: mergedMeasures,
                filters: first.query.filters,
                orderBy: [],
                limit: 500,
              }
              const mergedCompiled = compileAnalyticalQueryToDuckDbSqlForSpec(mergedQuery, spec)
              const mergedParams: readonly DuckDbParamValue[] = mergedCompiled.params
              const reader = await connection.runAndReadAll(mergedCompiled.sql, mergedParams)
              const scannedRows = reader.getRowObjectsJson().map((raw) => {
                const normalized: Record<string, string | number | boolean | null> = {}
                for (const [k, v] of Object.entries(raw)) normalized[k] = normalizeDuckDbValue(v)
                return normalized
              })

              let explainPlan: string | undefined
              if (includeProfile) {
                const expReader = await connection.runAndReadAll(`EXPLAIN ${mergedCompiled.sql}`, mergedParams)
                explainPlan = expReader.getRowObjectsJson()
                  .map(r => Object.values(r).map(v => String(v ?? '')).join(' '))
                  .join('\n')
                  .slice(0, 2_000)
              }
              const durationMs = Number((performance.now() - started).toFixed(2))
              const executedAt = new Date().toISOString()

              return group.map((item, idx) => {
                const localMap = queryMeasureMap[idx]!
                const compiled = compileAnalyticalQueryToDuckDbSqlForSpec(item.query, spec)
                const projected = scannedRows.map((row) => {
                  const out: Record<string, string | number | boolean | null> = {}
                  for (const dim of item.query.dimensions) out[dim] = row[dim] ?? null
                  for (const m of item.query.measures) {
                    const alias = localMap.get(m.id)!
                    out[m.id] = row[alias] ?? null
                  }
                  return out
                })
                sortAnalyticalRows(projected, item.query.orderBy)
                const sliced = projected.slice(0, item.query.limit)
                return {
                  queryId: item.query.id,
                  columns: [...compiled.outputColumns],
                  rows: sliced,
                  lineage: {
                    model: spec.id,
                    datasetKey: item.datasetKey,
                    sourceKind: spec.sourceKind === 'catalog-asset' ? 'duckdb-lakehouse-cohort' : spec.sourceKind,
                    tableName: spec.tableName,
                    workspaceId: actor.workspaceId,
                    epoch: actor.epoch,
                    snapshotId: item.snapshotId,
                    classification: lineageMeta.classification,
                    nature: lineageMeta.nature,
                    license: lineageMeta.license,
                    attribution: lineageMeta.attribution,
                    executedAt,
                  },
                  profile: {
                    durationMs,
                    cacheHit: false,
                    cacheKey: item.cacheKey,
                    consolidatedGroupSize: group.length,
                    sampleSizeN: totalN,
                    returnedRowCount: sliced.length,
                    missingCounts,
                    compiledSqlPreview: mergedCompiled.sql,
                    ...(explainPlan !== undefined ? { explainPlan } : {}),
                  },
                }
              })
            }

            const singleParams: readonly DuckDbParamValue[] = firstCompiled.params
            const reader = await connection.runAndReadAll(firstCompiled.sql, singleParams)
            const rows = reader.getRowObjectsJson().map((raw) => {
              const normalized: Record<string, string | number | boolean | null> = {}
              for (const [k, v] of Object.entries(raw)) normalized[k] = normalizeDuckDbValue(v)
              return normalized
            })
            let explainPlan: string | undefined
            if (includeProfile) {
              const expReader = await connection.runAndReadAll(`EXPLAIN ${firstCompiled.sql}`, singleParams)
              explainPlan = expReader.getRowObjectsJson()
                .map(r => Object.values(r).map(v => String(v ?? '')).join(' '))
                .join('\n')
                .slice(0, 2_000)
            }
            const durationMs = Number((performance.now() - started).toFixed(2))
            return [{
              queryId: first.query.id,
              columns: [...firstCompiled.outputColumns],
              rows,
              lineage: {
                model: spec.id,
                datasetKey: first.datasetKey,
                sourceKind: spec.sourceKind === 'catalog-asset' ? 'duckdb-lakehouse-cohort' : spec.sourceKind,
                tableName: spec.tableName,
                workspaceId: actor.workspaceId,
                epoch: actor.epoch,
                snapshotId: first.snapshotId,
                classification: lineageMeta.classification,
                nature: lineageMeta.nature,
                license: lineageMeta.license,
                attribution: lineageMeta.attribution,
                executedAt: new Date().toISOString(),
              },
              profile: {
                durationMs,
                cacheHit: false,
                cacheKey: first.cacheKey,
                consolidatedGroupSize: 1,
                sampleSizeN: totalN,
                returnedRowCount: rows.length,
                missingCounts,
                compiledSqlPreview: firstCompiled.sql,
                ...(explainPlan !== undefined ? { explainPlan } : {}),
              },
            }]
          },
        ),
        {
          config: {
            memory_limit: '256MB',
            threads: '1',
            autoinstall_known_extensions: 'false',
            allow_unsigned_extensions: 'false',
          },
        },
      )
    })
  }

  #resolveCatalogAssetFile(asset: CatalogAssetRecord): {
    readonly realFilePath: string
    readonly format: ProfileableDatasetFormat
  } {
    const uri = asset.manifest.storage.uri.trim()
    let candidatePath: string
    let allowedLocalRoots: readonly string[]

    if (uri.startsWith('blob://')) {
      let blobKey: string
      try {
        blobKey = assertSafeStorageKey(uri.slice('blob://'.length))
      } catch (error) {
        throw new AnalyticsError(
          'ANALYTICS_PATH_FORBIDDEN',
          error instanceof Error ? error.message : 'Invalid blob storage key.',
          403,
        )
      }
      candidatePath = resolve(this.#blobRootDir, ...blobKey.split('/'))
      allowedLocalRoots = [this.#blobRootDir]
    } else if (uri.startsWith('file://')) {
      try {
        candidatePath = fileURLToPath(uri)
      } catch {
        throw new AnalyticsError('ANALYTICS_PATH_FORBIDDEN', 'Invalid file:// storage URI.', 403)
      }
      allowedLocalRoots = [
        this.#blobRootDir,
        this.#runtimeDataDir,
        ...(this.#dataDir !== undefined ? [this.#dataDir] : []),
      ]
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) {
      throw new AnalyticsError(
        'ANALYTICS_UNSUPPORTED_STORAGE_URI',
        `Asset "${asset.assetId}@${asset.version}" uses non-local storage URI and must be synced locally before querying.`,
        400,
      )
    } else {
      const runtimeCandidate = isAbsolute(uri) ? resolve(uri) : resolve(this.#runtimeDataDir, uri)
      const dataCandidate = !isAbsolute(uri) && this.#dataDir !== undefined
        ? resolve(this.#dataDir, uri)
        : undefined
      candidatePath = existsSync(runtimeCandidate)
        ? runtimeCandidate
        : (dataCandidate !== undefined && existsSync(dataCandidate) ? dataCandidate : runtimeCandidate)
      allowedLocalRoots = [
        this.#blobRootDir,
        this.#runtimeDataDir,
        ...(this.#dataDir !== undefined ? [this.#dataDir] : []),
      ]
    }

    let realFilePath: string
    try {
      realFilePath = resolveContainedLocalFile({
        rootDir: candidatePath,
        allowedLocalRoots,
        protectedPaths: this.#protectedPaths,
      })
    } catch (error) {
      if (error instanceof DataSourceConnectorError) {
        if (error.code === 'SOURCE_FILE_NOT_FOUND') {
          throw new AnalyticsError(
            'DATASET_FILE_NOT_FOUND',
            `Dataset file for "${asset.assetId}@${asset.version}" was not found.`,
            404,
          )
        }
        throw new AnalyticsError(
          'ANALYTICS_PATH_FORBIDDEN',
          `Dataset file for "${asset.assetId}@${asset.version}" failed containment/security validation (${error.code}).`,
          403,
        )
      }
      throw error
    }

    if (GLOB_METACHAR_RE.test(realFilePath)) {
      throw new AnalyticsError(
        'ANALYTICS_PATH_FORBIDDEN',
        `Dataset file path for "${asset.assetId}@${asset.version}" contains forbidden glob metacharacters.`,
        403,
      )
    }

    let format: ProfileableDatasetFormat
    try {
      format = inferProfileableFormat(realFilePath, asset.manifest.storage.format)
    } catch (error) {
      if (error instanceof DataProfilerError) {
        throw new AnalyticsError('ANALYTICS_UNSUPPORTED_FORMAT', error.message, 400)
      }
      throw error
    }

    return { realFilePath, format }
  }

  #evaluateAnalysisPolicy(
    actor: AnalyticsActorContext,
    targetLabel: string,
    descriptor: PolicyEvaluationAssetDescriptor,
  ): void {
    const policyResult = this.#dataGovernance !== undefined
      ? this.#dataGovernance.evaluatePolicy(
          { workspaceId: actor.workspaceId, actorId: actor.actorId },
          {
            asset: descriptor,
            operation: 'analysis',
            targetEgressZone: 'self-hosted',
            includesRowData: true,
          },
        )
      : evaluateDataPolicy({
          asset: descriptor,
          operation: 'analysis',
          targetEgressZone: 'self-hosted',
          includesRowData: true,
        })

    if (!policyResult.allowed) {
      throw new AnalyticsError(
        policyResult.reasonCode,
        `Data Usage Policy blocked analytics access to "${targetLabel}": ${policyResult.message}`,
        403,
        { policyResult },
      )
    }
  }

  assertCatalogAssetPolicyAllowed(actor: AnalyticsActorContext, asset: CatalogAssetRecord): void {
    const contracts = this.#catalogStore?.listContracts({ assetId: asset.assetId }).map(c => c.contract) ?? []
    const descriptor = assetManifestToPolicyDescriptor(asset.manifest, contracts)
    this.#evaluateAnalysisPolicy(actor, `${asset.assetId}@${asset.version}`, descriptor)
  }

  #assertSemanticModelPolicyAllowed(actor: AnalyticsActorContext, spec: SemanticModelSpec): void {
    const catalogAsset = this.#catalogStore?.getAsset(`lakehouse.${spec.tableName}`)
      ?? this.#catalogStore?.getAsset(spec.id)
    if (catalogAsset !== undefined) {
      this.assertCatalogAssetPolicyAllowed(actor, catalogAsset)
      return
    }
    const lineageMeta = this.#resolveLineageMetadata(spec)
    const isCohort = spec.sourceKind === 'duckdb-lakehouse-cohort'
    const descriptor: PolicyEvaluationAssetDescriptor = {
      assetId: isCohort ? `lakehouse.${spec.tableName}` : spec.id,
      assetVersion: 'live',
      classification: lineageMeta.classification,
      nature: lineageMeta.nature,
      usagePolicy: buildDefaultDataUsagePolicy({
        classification: lineageMeta.classification,
        nature: lineageMeta.nature,
        redistribution: isCohort,
      }),
      licenseRedistribution: isCohort,
      ...(lineageMeta.classification === 'public-deidentified'
        ? { deidentificationNoDirectIdentifiers: true }
        : {}),
    }
    this.#evaluateAnalysisPolicy(actor, spec.id, descriptor)
  }

  async #resolveDatasetTarget(
    actor: AnalyticsActorContext,
    target: AnalyticsDatasetTarget,
  ): Promise<ResolvedDatasetTarget> {
    if (target.modelId !== undefined) {
      const spec = SEMANTIC_MODEL_SPECS[target.modelId]
      if (spec.sourceKind === 'his-live-view' && isHisLiveModelId(spec.id)) {
        this.#assertSemanticModelPolicyAllowed(actor, spec)
        const snapshotKey = this.#resolveSnapshotId(actor, spec)
        return {
          kind: 'his-live-view',
          datasetKey: spec.id,
          modelId: spec.id,
          spec,
          nature: 'simulated',
          classification: spec.classification,
          snapshotKey,
          schema: spec.columns.map(c => ({ name: c.name, type: c.type, label: c.label })),
        }
      }

      await this.ensureSpecialtyCohortsReady()
      this.#assertSemanticModelPolicyAllowed(actor, spec)
      const store = this.#ensureStore()
      const snapshot = store.getSnapshot(spec.tableName)
      if (snapshot === undefined) {
        throw new AnalyticsError(
          'DATASET_UNAVAILABLE',
          `DuckLake cohort snapshot "${spec.tableName}" is unavailable.`,
          404,
        )
      }
      const parquetPath = await store.resolveVerifiedParquetPath(snapshot)
      const lineageMeta = this.#resolveLineageMetadata(spec)
      return {
        kind: 'local-file',
        datasetKey: spec.id,
        filePath: parquetPath,
        format: 'parquet',
        nature: lineageMeta.nature,
        classification: lineageMeta.classification,
        snapshotKey: `${spec.tableName}@v${snapshot.snapshotVersion}:${snapshot.parquetSha256.slice(0, 12)}`,
        knownSchema: spec.columns.map(c => ({ name: c.name, type: c.type, label: c.label })),
      }
    }

    const assetId = target.assetId
    if (assetId === undefined) {
      throw new AnalyticsError('INVALID_TARGET', 'Specify either modelId or assetId.', 400)
    }
    if (this.#catalogStore === undefined) {
      throw new AnalyticsError('CATALOG_UNAVAILABLE', 'DataCatalogStore is not attached to analytics gateway.', 503)
    }

    const asset = this.#catalogStore.getAsset(assetId, target.version)
    if (asset === undefined) {
      throw new AnalyticsError(
        'DATASET_NOT_FOUND',
        `Catalog asset "${assetId}"${target.version !== undefined ? `@${target.version}` : ''} was not found.`,
        404,
      )
    }

    this.assertCatalogAssetPolicyAllowed(actor, asset)
    const { realFilePath, format } = this.#resolveCatalogAssetFile(asset)
    const effectiveNature = inferEffectiveDataNature({
      classification: asset.manifest.classification,
      origin: asset.manifest.origin,
      nature: asset.manifest.nature,
    })

    return {
      kind: 'local-file',
      datasetKey: `${asset.assetId}@${asset.version}`,
      filePath: realFilePath,
      format,
      nature: effectiveNature,
      classification: asset.manifest.classification,
      snapshotKey: `${asset.assetId}@${asset.version}:${asset.manifest.storage.sha256 ?? realFilePath}`,
    }
  }

  async #inspectLocalFileSchema(
    filePath: string,
    format: ProfileableDatasetFormat,
    cacheKey: string,
  ): Promise<readonly AnalyticsColumn[]> {
    const cached = this.#fileSchemaCache.get(cacheKey)
    if (cached !== undefined) return cached

    const schema = await this.#readPool.run(async () =>
      withDuckDbConnection(async (connection) =>
        runWithConnectionTimeout(
          connection,
          this.#readTimeoutMs,
          'ANALYTICS_QUERY_TIMEOUT',
          'Dataset schema inspection',
          async () => {
            const readerSql = buildDuckDbReaderSql(format, filePath)
            await connection.run(`CREATE TEMP TABLE __cm_describe_src AS SELECT * FROM ${readerSql} LIMIT 0`)
            await connection.run('SET enable_external_access = false')
            await connection.run('SET lock_configuration = true')
            const describeReader = await connection.runAndReadAll('DESCRIBE __cm_describe_src')
            return describeReader.getRowObjectsJson().map((raw): AnalyticsColumn => {
              const parsed = describeRowSchema.parse(raw)
              return {
                name: parsed.column_name,
                type: mapDuckDbTypeToAnalyticsColumnType(parsed.column_type),
              }
            })
          },
        ),
        {
          config: {
            memory_limit: '256MB',
            threads: '1',
            autoinstall_known_extensions: 'false',
            allow_unsigned_extensions: 'false',
          },
        },
      ),
    )

    this.#putFileSchemaCache(cacheKey, schema)
    return schema
  }

  async inspectTargetSchema(
    actor: AnalyticsActorContext,
    target: AnalyticsDatasetTarget,
  ): Promise<{
    readonly datasetKey: string
    readonly nature: DataNature
    readonly classification: DataClassification
    readonly schema: readonly AnalyticsColumn[]
  }> {
    const resolved = await this.#resolveDatasetTarget(actor, target)
    if (resolved.kind === 'his-live-view') {
      return {
        datasetKey: resolved.datasetKey,
        nature: resolved.nature,
        classification: resolved.classification,
        schema: resolved.schema,
      }
    }
    const schema = resolved.knownSchema
      ?? await this.#inspectLocalFileSchema(resolved.filePath, resolved.format, resolved.snapshotKey)
    return {
      datasetKey: resolved.datasetKey,
      nature: resolved.nature,
      classification: resolved.classification,
      schema,
    }
  }

  async executePerspectiveVirtual(
    actor: AnalyticsActorContext,
    request: PerspectiveVirtualRequest,
    options?: { readonly wantBinaryArrow?: boolean },
  ): Promise<PerspectiveVirtualExecutionResult> {
    const started = performance.now()
    const resolved = await this.#resolveDatasetTarget(actor, request.target)
    const schemaColumns = resolved.kind === 'his-live-view'
      ? resolved.schema
      : (resolved.knownSchema ?? await this.#inspectLocalFileSchema(resolved.filePath, resolved.format, resolved.snapshotKey))

    let compiled
    try {
      compiled = compilePerspectiveViewToDuckDbSql(request.viewConfig, schemaColumns, '__cm_perspective_source')
    } catch (error) {
      if (error instanceof PerspectiveCompileError) {
        throw new AnalyticsError(error.code, error.message, 400)
      }
      throw error
    }

    const wantArrow = request.format === 'arrow-ipc' || options?.wantBinaryArrow === true
    const cacheKey = createHash('sha256')
      .update(JSON.stringify({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        roleCode: actor.roleCode,
        datasetKey: resolved.datasetKey,
        snapshotKey: resolved.snapshotKey,
        viewKey: compiled.canonicalKey,
        format: request.format,
        wantArrow,
      }))
      .digest('hex')

    const cached = this.#perspectiveCache.get(cacheKey)
    if (cached !== undefined) {
      return {
        response: perspectiveVirtualResponseSchema.parse({
          ...cached.response,
          cacheHit: true,
          durationMs: Number((performance.now() - started).toFixed(2)),
        }),
        ...(cached.arrowIpcBytes !== undefined ? { arrowIpcBytes: cached.arrowIpcBytes } : {}),
      }
    }

    let finalRows: readonly Record<string, string | number | boolean | null>[]
    let totalRowsEstimate: number
    let truncated: boolean

    if (resolved.kind === 'his-live-view') {
      const rawRows = this.#readPort.readHisModelRows(
        { workspaceId: actor.workspaceId, epoch: actor.epoch },
        resolved.modelId,
      )
      const evaluated = evaluatePerspectiveViewInMemory(request.viewConfig, schemaColumns, rawRows)
      finalRows = evaluated.rows
      totalRowsEstimate = evaluated.totalRows
      truncated = evaluated.truncated
    } else {
      const executed = await this.#readPool.run(async () =>
        withDuckDbConnection(async (connection) =>
          runWithConnectionTimeout(
            connection,
            this.#readTimeoutMs,
            'PERSPECTIVE_QUERY_TIMEOUT',
            'Perspective virtual query',
            async () => {
              const readerSql = buildDuckDbReaderSql(resolved.format, resolved.filePath)
              await connection.run(`CREATE TEMP TABLE __cm_perspective_source AS SELECT * FROM ${readerSql}`)
              await connection.run('SET enable_external_access = false')
              await connection.run('SET lock_configuration = true')

              const params: readonly DuckDbParamValue[] = compiled.params
              const countReader = await connection.runAndReadAll(compiled.countSql, params)
              const totalRows = Number(countReader.getRowObjectsJson()[0]?.total_rows ?? 0)

              const dataReader = await connection.runAndReadAll(compiled.sql, params)
              const rawRows = dataReader.getRowObjectsJson().map((raw) => {
                const normalized: Record<string, string | number | boolean | null> = {}
                for (const [k, v] of Object.entries(raw)) normalized[k] = normalizeDuckDbValue(v)
                return normalized
              })
              const isTruncated = rawRows.length > compiled.limit
              const sliced = isTruncated ? rawRows.slice(0, compiled.limit) : rawRows
              return {
                rows: sliced,
                totalRows: Number.isFinite(totalRows) && totalRows >= 0 ? Math.trunc(totalRows) : sliced.length,
                truncated: isTruncated,
              }
            },
          ),
          {
            config: {
              memory_limit: '256MB',
              threads: '1',
              autoinstall_known_extensions: 'false',
              allow_unsigned_extensions: 'false',
            },
          },
        ),
      )
      finalRows = executed.rows
      totalRowsEstimate = executed.totalRows
      truncated = executed.truncated
    }

    const columnar = rowsToColumnarRecord(compiled.outputSchema, finalRows)
    const arrowIpcBytes = wantArrow ? encodeColumnsToArrowIpc(compiled.outputSchema, columnar) : undefined
    const durationMs = Number((performance.now() - started).toFixed(2))

    const response = perspectiveVirtualResponseSchema.parse({
      datasetKey: resolved.datasetKey,
      nature: resolved.nature,
      classification: resolved.classification,
      schema: [...compiled.outputSchema],
      columns: request.format === 'arrow-ipc' ? {} : columnar,
      rowCount: finalRows.length,
      totalRowsEstimate,
      truncated,
      transport: request.format === 'arrow-ipc' ? 'arrow-ipc-base64' : 'columnar-json',
      ...(request.format === 'arrow-ipc' && arrowIpcBytes !== undefined
        ? { arrowIpcBase64: Buffer.from(arrowIpcBytes).toString('base64') }
        : {}),
      durationMs,
      cacheHit: false,
    })

    this.#putPerspectiveCache(cacheKey, {
      response,
      ...(arrowIpcBytes !== undefined ? { arrowIpcBytes } : {}),
      cachedAtMs: Date.now(),
    })

    return {
      response,
      ...(arrowIpcBytes !== undefined ? { arrowIpcBytes } : {}),
    }
  }

  /**
   * Executes a Mosaic SQL query inside a fresh, single-snapshot isolated `:memory:` DuckDB sandbox:
   * 1. Pure AST/token guard (`validateMosaicSandboxSql`) rejects DDL/DML/pragmas/files/recursion/foreign tables.
   * 2. Policy Gateway + symlink/SQLite/glob path containment validates the ONE target dataset.
   * 3. Fresh `:memory:` DuckDB (`memory_limit=256MB`, `threads=1`, no extensions) loads ONLY `dataset`.
   * 4. Immediately locks down `SET enable_external_access = false` and `SET lock_configuration = true`.
   * 5. Wraps query in `SELECT * FROM (...) AS _cm_mosaic LIMIT maxRows + 1` with 5,000ms `conn.interrupt()`.
   */
  async executeMosaicQuery(
    actor: AnalyticsActorContext,
    request: MosaicQueryRequest,
    options?: { readonly wantBinaryArrow?: boolean },
  ): Promise<MosaicQueryExecutionResult> {
    const started = performance.now()
    let validated
    try {
      validated = validateMosaicSandboxSql(request.sql)
    } catch (error) {
      if (error instanceof MosaicSqlGuardError) {
        throw new AnalyticsError(error.code, error.message, 400)
      }
      throw error
    }

    const resolved = await this.#resolveDatasetTarget(actor, request.target)
    const maxRows = Math.max(1, Math.min(10_000, request.maxRows))
    const wantArrow = request.format === 'arrow-ipc' || options?.wantBinaryArrow === true

    const executed = await this.#readPool.run(async () =>
      withDuckDbConnection(async (connection) => {
        if (resolved.kind === 'his-live-view') {
          const colDefs = resolved.spec.columns.map((col) => {
            const duckType = col.type === 'number'
              ? 'DOUBLE'
              : col.type === 'boolean'
                ? 'BOOLEAN'
                : 'VARCHAR'
            return `"${col.name.replaceAll('"', '""')}" ${duckType}`
          }).join(', ')
          await connection.run(`CREATE TEMP TABLE dataset (${colDefs})`)

          const liveRows = this.#readPort.readHisModelRows(
            { workspaceId: actor.workspaceId, epoch: actor.epoch },
            resolved.modelId,
          )
          const cols = resolved.spec.columns
          const batchSize = 50
          for (let offset = 0; offset < liveRows.length; offset += batchSize) {
            const slice = liveRows.slice(offset, offset + batchSize)
            const params: DuckDbParamValue[] = []
            const tuples: string[] = []
            for (const row of slice) {
              const placeholders: string[] = []
              for (const col of cols) {
                const rawVal = row[col.name]
                params.push(rawVal === undefined ? null : rawVal)
                placeholders.push(`$${params.length}`)
              }
              tuples.push(`(${placeholders.join(', ')})`)
            }
            await connection.run(`INSERT INTO dataset VALUES ${tuples.join(', ')}`, params)
          }
        } else {
          const readerSql = buildDuckDbReaderSql(resolved.format, resolved.filePath)
          await connection.run(`CREATE TEMP TABLE dataset AS SELECT * FROM ${readerSql}`)
        }

        // Hard sandbox lockdown immediately after loading the single authorized snapshot
        await connection.run('SET enable_external_access = false')
        await connection.run('SET lock_configuration = true')

        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          if (isInterruptibleConnection(connection)) {
            connection.interrupt()
          }
        }, this.#mosaicTimeoutMs)

        try {
          const wrappedSql = `SELECT * FROM (${validated.safeSql}) AS _cm_mosaic LIMIT ${maxRows + 1}`

          // DuckDB native defense-in-depth before executing user SQL:
          // 1) verify single statement on both inner and wrapped SQL
          // 2) verify every referenced non-CTE base table is strictly 'dataset'
          if (hasExtractStatements(connection)) {
            const innerStatements = await connection.extractStatements(validated.safeSql)
            if (innerStatements.count !== 1) {
              throw new AnalyticsError(
                'MOSAIC_SQL_MULTI_STATEMENT',
                'Stacked multi-statement SQL is forbidden in Mosaic sandbox.',
                400,
              )
            }
            const wrappedStatements = await connection.extractStatements(wrappedSql)
            if (wrappedStatements.count !== 1) {
              throw new AnalyticsError(
                'MOSAIC_SQL_MULTI_STATEMENT',
                'Stacked multi-statement SQL is forbidden in Mosaic sandbox.',
                400,
              )
            }
          }
          if (hasGetTableNames(connection)) {
            const qualifiedTables = await connection.getTableNames(validated.safeSql, true)
            for (const tableRef of qualifiedTables) {
              if (!isAllowedDuckDbQualifiedTableRef(tableRef)) {
                throw new AnalyticsError(
                  'MOSAIC_SQL_FORBIDDEN_TABLE',
                  'Query references a table outside the authorized Mosaic dataset sandbox.',
                  400,
                )
              }
            }
            const unqualifiedTables = await connection.getTableNames(validated.safeSql, false)
            for (const tableName of unqualifiedTables) {
              if (tableName.trim().toLowerCase() !== 'dataset') {
                throw new AnalyticsError(
                  'MOSAIC_SQL_FORBIDDEN_TABLE',
                  'Query references a table outside the authorized Mosaic dataset sandbox.',
                  400,
                )
              }
            }
          }

          const reader = await connection.runAndReadAll(wrappedSql)
          const columnNames = reader.columnNames()
          const rawRows = reader.getRowObjectsJson().map((raw) => {
            const normalized: Record<string, string | number | boolean | null> = {}
            for (const [k, v] of Object.entries(raw)) normalized[k] = normalizeDuckDbValue(v)
            return normalized
          })
          const truncated = rawRows.length > maxRows
          const rows = truncated ? rawRows.slice(0, maxRows) : rawRows
          const schema: AnalyticsColumn[] = columnNames.map((name) => ({
            name,
            type: inferColumnTypeFromValues(rows.map(r => r[name] ?? null)),
          }))
          return { schema, rows, truncated }
        } catch (error) {
          sanitizeMosaicExecutionError(error, timedOut, this.#mosaicTimeoutMs)
        } finally {
          clearTimeout(timer)
        }
      }, {
        config: {
          memory_limit: '256MB',
          threads: '1',
          autoinstall_known_extensions: 'false',
          allow_unsigned_extensions: 'false',
        },
      }),
    )

    const arrowIpcBytes = wantArrow ? encodeRowsToArrowIpc(executed.schema, executed.rows) : undefined
    const durationMs = Number((performance.now() - started).toFixed(2))

    const response = mosaicQueryResponseSchema.parse({
      datasetKey: resolved.datasetKey,
      nature: resolved.nature,
      classification: resolved.classification,
      schema: [...executed.schema],
      rows: request.format === 'arrow-ipc' ? [] : [...executed.rows],
      rowCount: executed.rows.length,
      truncated: executed.truncated,
      transport: request.format === 'arrow-ipc' ? 'arrow-ipc-base64' : 'json',
      ...(request.format === 'arrow-ipc' && arrowIpcBytes !== undefined
        ? { arrowIpcBase64: Buffer.from(arrowIpcBytes).toString('base64') }
        : {}),
      durationMs,
      sandboxEnforced: true,
    })

    return {
      response,
      ...(arrowIpcBytes !== undefined ? { arrowIpcBytes } : {}),
    }
  }

  /**
   * Generates a reproducible seeded synthetic performance benchmark Parquet dataset (1k..1M rows)
   * inside the serialized Batch Write Queue, stores it in Zone 2 BlobStore, and registers it in
   * DataCatalogStore explicitly tagged `nature: 'simulated'`, `classification: 'synthetic'`,
   * `origin: 'authored-synthetic'` (so Policy Guard 4 blocks it from observed research).
   */
  async materializeSyntheticBenchmark(
    request: MaterializeSyntheticBenchmarkRequest,
  ): Promise<MaterializeSyntheticBenchmarkResponse> {
    const started = performance.now()
    const expectedSnapshotId = `rows:${request.rowCount}:seed:${request.seed}`

    return this.#enqueueBatchWrite(async () => {
      // Fast cache check: reuse already materialized identical synthetic benchmark asset
      const existing = this.#catalogStore?.getAsset(request.assetId, request.version)
      if (
        existing !== undefined
        && existing.manifest.nature === 'simulated'
        && existing.manifest.classification === 'synthetic'
        && existing.manifest.lineage?.snapshotId === expectedSnapshotId
        && existing.manifest.storage.sha256 !== undefined
        && existing.manifest.storage.byteLength !== undefined
        && existing.manifest.storage.uri.startsWith('blob://')
      ) {
        const blobKey = existing.manifest.storage.uri.slice('blob://'.length)
        const intact = await this.#blobStore.verifySha256(blobKey, existing.manifest.storage.sha256)
        if (intact) {
          return materializeSyntheticBenchmarkResponseSchema.parse({
            assetId: request.assetId,
            version: request.version,
            rowCount: request.rowCount,
            byteLength: existing.manifest.storage.byteLength,
            sha256: existing.manifest.storage.sha256,
            nature: 'simulated',
            classification: 'synthetic',
            durationMs: Number((performance.now() - started).toFixed(2)),
            cached: true,
          })
        }
      }

      await mkdir(this.#stagingDir, { recursive: true })
      const tmpParquetPath = join(this.#stagingDir, `synthetic-bench-${randomUUID()}.parquet`)

      try {
        await withDuckDbConnection(async (connection) => {
          const escapedOut = escapeSqlStringLiteral(toDuckDbPath(tmpParquetPath))
          const seedExpr = `CAST(${request.seed} AS BIGINT)`
          const rowLimit = request.rowCount + 1
          await connection.run(`
            COPY (
              SELECT
                CAST(i AS BIGINT) AS patient_idx,
                CASE ((i * 17 + ${seedExpr}) % 8)
                  WHEN 0 THEN '心内科'
                  WHEN 1 THEN '内分泌科'
                  WHEN 2 THEN '肾内科'
                  WHEN 3 THEN '呼吸内科'
                  WHEN 4 THEN '神经内科'
                  WHEN 5 THEN '消化内科'
                  WHEN 6 THEN '全科医学科'
                  ELSE '老年医学科'
                END AS department,
                CAST(18 + ((i * 31 + ${seedExpr}) % 72) AS INTEGER) AS age_years,
                ROUND(4.8 + (((i * 73 + ${seedExpr} * 13) % 620) / 100.0), 2) AS hba1c,
                ROUND(22.0 + (((i * 97 + ${seedExpr} * 7) % 980) / 10.0), 1) AS egfr,
                CAST(96 + ((i * 53 + ${seedExpr} * 11) % 88) AS INTEGER) AS systolic_bp,
                ROUND((((i * 41 + ${seedExpr} * 19) % 1000) / 1000.0), 3) AS risk_score,
                '2026-' || LPAD(CAST(1 + (((i // 8) + ${seedExpr}) % 12) AS VARCHAR), 2, '0') AS visit_month
              FROM range(1, ${rowLimit}) AS t(i)
            ) TO ${escapedOut} (FORMAT PARQUET, COMPRESSION ZSTD)
          `)
        }, {
          config: {
            memory_limit: '512MB',
            threads: '2',
            autoinstall_known_extensions: 'false',
            allow_unsigned_extensions: 'false',
          },
        })

        const { sha256, byteLength } = await computeFileSha256AndSize(tmpParquetPath)
        const blobKey = contentAddressedBlobKey(sha256)
        const fileStream = await openFileReadStream(tmpParquetPath)
        await this.#blobStore.putStream(blobKey, fileStream, {
          contentType: 'application/vnd.apache.parquet',
          expectedSha256: sha256,
        })

        const nowIso = new Date().toISOString()
        const manifest = clinMeshAssetManifestSchema.parse({
          schemaVersion: 'clinmesh.asset.v1',
          id: request.assetId,
          version: request.version,
          category: 'benchmark',
          packKind: 'dataset-package',
          title: `合成性能基准数据集 (${request.rowCount.toLocaleString('en-US')} 行 · seed=${request.seed})`,
          description: `用于 Data Studio Explorer（Chart.js / Vega-Lite / Perspective / Mosaic）性能基准对比的可复现合成 Parquet 数据集（rows=${request.rowCount}, seed=${request.seed}；nature=simulated，严禁用于真实观测临床科研）。`,
          classification: 'synthetic',
          origin: 'authored-synthetic',
          nature: 'simulated',
          usagePolicy: buildDefaultDataUsagePolicy({
            classification: 'synthetic',
            nature: 'simulated',
            redistribution: true,
          }),
          source: {
            publisher: 'ClinMesh Analytics Benchmark Generator',
            sourceId: `synthetic-benchmark-${request.rowCount}-seed-${request.seed}`,
            retrievedAt: nowIso,
          },
          license: {
            id: 'CC0-1.0',
            redistribution: true,
            attribution: 'ClinMesh Deterministic Synthetic Performance Benchmark (nature=simulated, non-research)',
          },
          storage: {
            format: 'parquet',
            uri: `blob://${blobKey}`,
            sha256,
            byteLength,
          },
          lineage: {
            recipeId: 'synthetic-benchmark-v1',
            recipeVersion: `rows-${request.rowCount}-seed-${request.seed}`,
            snapshotId: expectedSnapshotId,
          },
          createdAt: nowIso,
        })

        this.#catalogStore?.registerAsset(manifest)
        this.#putFileSchemaCache(`${request.assetId}@${request.version}:${sha256}`, SYNTHETIC_BENCHMARK_COLUMNS)

        return materializeSyntheticBenchmarkResponseSchema.parse({
          assetId: request.assetId,
          version: request.version,
          rowCount: request.rowCount,
          byteLength,
          sha256,
          nature: 'simulated',
          classification: 'synthetic',
          durationMs: Number((performance.now() - started).toFixed(2)),
          cached: false,
        })
      } finally {
        await rm(tmpParquetPath, { force: true }).catch(() => undefined)
      }
    })
  }

  getAvailableModelIds(): ReadonlySet<string> {
    const ids = new Set<string>(['his_encounters', 'his_observations', 'his_diagnoses', 'his_medications'])
    if (this.#store !== null) {
      for (const table of SPECIALTY_COHORT_TABLES) {
        if (this.#store.getSnapshot(table) !== undefined) {
          ids.add(table)
        }
      }
    } else {
      for (const table of SPECIALTY_COHORT_TABLES) ids.add(table)
    }
    return ids
  }

  getSyntheticBenchmarkColumns(): readonly AnalyticsColumn[] {
    return SYNTHETIC_BENCHMARK_COLUMNS
  }

  async close(): Promise<void> {
    await this.#batchWriteQueue
    this.#store?.close()
    this.#store = null
    this.#cache.clear()
    this.#perspectiveCache.clear()
    this.#fileSchemaCache.clear()
  }
}
