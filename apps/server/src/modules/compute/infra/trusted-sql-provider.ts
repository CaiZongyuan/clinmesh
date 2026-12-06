import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, resolve } from 'node:path'
import {
  COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
  type ComputeJobLogBatch,
  type ComputeJobOutputManifest,
  type ComputeLogStream,
  type ComputeProviderCapability,
  type ComputeTrustProfileConfig,
} from '@clinmesh/contracts/compute-job'
import {
  clinMeshAssetManifestSchema,
  safeRelativePosixPathSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  type ClinMeshAssetManifest,
  type DataNature,
} from '@clinmesh/contracts/data-foundation'
import {
  withDuckDbConnection,
  type DuckDbParamValue,
} from '@clinmesh/data-foundation/lakehouse'
import { computeFileSha256AndSize } from '@clinmesh/data-foundation/storage'
import {
  ComputeError,
  DEFAULT_MAX_RETAINED_ATTEMPTS,
  evictFinishedAttempts,
  type AuthorizedInputFile,
  type ComputeCollectedOutputs,
  type ComputeExecutionContext,
  type ComputeExecutionHandle,
  type ComputeExecutionStatus,
  type ComputeProvider,
} from '../domain/compute-provider.ts'
import { appendComputeLogChunk, readComputeJobLogs } from './log-reader.ts'
import { resolveContainedOutputFile } from './output-verifier.ts'

const MAX_SQL_LENGTH = 32_000
const MAX_RESULT_ROWS = 500_000
const DUCKDB_MEMORY_LIMIT = '256MB'

const FORBIDDEN_SQL_IDENTIFIERS = new Set([
  'ATTACH',
  'DETACH',
  'COPY',
  'EXPORT',
  'IMPORT',
  'INSTALL',
  'LOAD',
  'PRAGMA',
  'SET',
  'RESET',
  'CALL',
  'CREATE',
  'ALTER',
  'DROP',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'TRUNCATE',
  'VACUUM',
  'CHECKPOINT',
  'USE',
  'EXEC',
  'EXECUTE',
  'PREPARE',
  'DEALLOCATE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'TRANSACTION',
  'READ_PARQUET',
  'READ_CSV',
  'READ_CSV_AUTO',
  'READ_JSON',
  'READ_JSON_AUTO',
  'READ_NDJSON',
  'READ_NDJSON_AUTO',
  'READ_NDJSON_OBJECTS',
  'READ_JSON_OBJECTS',
  'READ_TEXT',
  'READ_BLOB',
  'READ_LINES',
  'READ_XLSX',
  'READ_STAT',
  'PARQUET_SCAN',
  'PARQUET_METADATA',
  'PARQUET_SCHEMA',
  'PARQUET_KV_METADATA',
  'CSV_SCAN',
  'JSON_SCAN',
  'GLOB',
  'LS',
  'SQLITE_MASTER',
  'SQLITE_TEMP_MASTER',
  'SQLITE_SCHEMA',
  'SQLITE_SCAN',
  'SQLITE_ATTACH',
  'POSTGRES_SCAN',
  'POSTGRES_ATTACH',
  'MYSQL_SCAN',
  'MYSQL_ATTACH',
  'ICEBERG_SCAN',
  'DELTA_SCAN',
  'DUCKDB_SETTINGS',
  'DUCKDB_TABLES',
  'DUCKDB_DATABASES',
  'DUCKDB_EXTENSIONS',
  'DUCKDB_SECRETS',
  'DUCKDB_FUNCTIONS',
  'DUCKDB_VIEWS',
  'DUCKDB_COLUMNS',
  'DUCKDB_MEMORY',
  'DUCKDB_TEMPORARY_FILES',
  'PRAGMA_DATABASE_LIST',
  'PRAGMA_VERSION',
  'PRAGMA_PLATFORM',
  'PRAGMA_STORAGE_INFO',
  'PRAGMA_METADATA_INFO',
  'CURRENT_SETTING',
  'GETENV',
  'WHICH_SECRET',
  'SECRET',
  'QUERY_TABLE',
  'FORCE_CHECKPOINT',
])

const FORBIDDEN_SQL_PREFIXES = [
  'DUCKDB_',
  'PRAGMA_',
  'SQLITE_',
  'POSTGRES_',
  'MYSQL_',
  'ICEBERG_',
  'DELTA_',
  'PARQUET_',
] as const

function isForbiddenSqlIdentifier(word: string, followedByOpenParen: boolean): boolean {
  if (FORBIDDEN_SQL_IDENTIFIERS.has(word)) return true
  for (const prefix of FORBIDDEN_SQL_PREFIXES) {
    if (word.startsWith(prefix)) return true
  }
  if (followedByOpenParen && word.startsWith('READ_')) {
    return true
  }
  return false
}

function isNextNonSpaceOpenParen(text: string, startIdx: number): boolean {
  let idx = startIdx
  while (idx < text.length) {
    const ch = text[idx]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      idx += 1
      continue
    }
    return ch === '('
  }
  return false
}

function escapeSqlLiteral(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function toDuckDbPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

function sanitizeSqlAlias(raw: string): string | undefined {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (cleaned.length === 0) return undefined
  const prefixed = /^[a-z_]/.test(cleaned) ? cleaned : `t_${cleaned}`
  return prefixed.slice(0, 63)
}

type ActiveDuckDbConnection = Parameters<Parameters<typeof withDuckDbConnection>[0]>[0]

function isInterruptibleConnection(conn: unknown): conn is { interrupt: () => void } {
  return (
    typeof conn === 'object'
    && conn !== null
    && 'interrupt' in conn
    && typeof conn.interrupt === 'function'
  )
}

function interruptConnection(conn: ActiveDuckDbConnection | undefined): void {
  if (conn === undefined || !isInterruptibleConnection(conn)) return
  try {
    conn.interrupt()
  } catch {
    // Best-effort interruption; connection may already be closed
  }
}

/**
 * Computes conservative output `DataNature` propagation from authorized inputs:
 * - Preserves `'reference'` when all inputs are `'reference'`.
 * - Produces `'observed'` only when observed inputs are present and zero simulated/mixed inputs exist.
 * - Produces `'mixed'` when mixed inputs exist or observed + simulated inputs are combined.
 * - Produces `'simulated'` when no inputs exist or only simulated (+ optional reference) inputs exist.
 */
function propagateOutputNature(inputs: readonly AuthorizedInputFile[]): DataNature {
  if (inputs.length === 0) return 'simulated'
  if (inputs.every(item => item.nature === 'reference')) return 'reference'
  if (inputs.some(item => item.nature === 'mixed')) return 'mixed'
  const hasObserved = inputs.some(item => item.nature === 'observed')
  const hasSimulated = inputs.some(item => item.nature === 'simulated')
  if (hasObserved && hasSimulated) return 'mixed'
  if (hasSimulated) return 'simulated'
  if (hasObserved && inputs.every(item => item.nature === 'observed' || item.nature === 'reference')) {
    return 'observed'
  }
  return 'mixed'
}

/**
 * Strictly validates that a Trusted SQL transformation consists of a single read-only
 * `SELECT` or `WITH ... SELECT` statement with zero comments, zero semicolons, and
 * zero DDL/DML/external-file/extension/metadata tokens — whether quoted or unquoted.
 */
export function validateTrustedTransformSql(rawSql: string): string {
  const trimmed = rawSql.trim()
  if (trimmed.length === 0) {
    throw new ComputeError('TRUSTED_SQL_INVALID', 'Trusted SQL query must not be empty', 400)
  }
  if (trimmed.length > MAX_SQL_LENGTH) {
    throw new ComputeError(
      'TRUSTED_SQL_INVALID',
      `Trusted SQL query exceeds maximum allowed length (${MAX_SQL_LENGTH})`,
      400,
    )
  }

  const keywords: string[] = []
  let i = 0
  const len = trimmed.length

  while (i < len) {
    const ch = trimmed[i]!
    const next = i + 1 < len ? trimmed[i + 1] : undefined

    if (ch === '\0') {
      throw new ComputeError('TRUSTED_SQL_INVALID', 'Trusted SQL must not contain NUL bytes', 400)
    }
    if (ch === ';') {
      throw new ComputeError('TRUSTED_SQL_FORBIDDEN', 'Trusted SQL must be a single statement without semicolons', 400)
    }
    if ((ch === '-' && next === '-') || (ch === '/' && next === '*') || (ch === '*' && next === '/')) {
      throw new ComputeError('TRUSTED_SQL_FORBIDDEN', 'Trusted SQL must not contain SQL comments', 400)
    }

    // Single-quoted string literal (skip contents safely)
    if (ch === '\'') {
      i += 1
      let closed = false
      while (i < len) {
        if (trimmed[i] === '\'') {
          if (i + 1 < len && trimmed[i + 1] === '\'') {
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        i += 1
      }
      if (!closed) {
        throw new ComputeError('TRUSTED_SQL_INVALID', 'Unterminated string literal in Trusted SQL', 400)
      }
      continue
    }

    // Double-quoted identifier: unquote & normalize to prevent `"duckdb_settings"()` / `"read_parquet"()` bypass
    if (ch === '"') {
      i += 1
      const chars: string[] = []
      let closed = false
      while (i < len) {
        if (trimmed[i] === '"') {
          if (i + 1 < len && trimmed[i + 1] === '"') {
            chars.push('"')
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        chars.push(trimmed[i]!)
        i += 1
      }
      if (!closed) {
        throw new ComputeError('TRUSTED_SQL_INVALID', 'Unterminated quoted identifier in Trusted SQL', 400)
      }
      const unquotedUpper = chars.join('').trim().toUpperCase()
      const followedByParen = isNextNonSpaceOpenParen(trimmed, i)
      if (isForbiddenSqlIdentifier(unquotedUpper, followedByParen)) {
        throw new ComputeError(
          'TRUSTED_SQL_FORBIDDEN',
          `Forbidden quoted SQL identifier or system function "${unquotedUpper}" is blocked in TrustedSqlProvider`,
          403,
        )
      }
      continue
    }

    // Unquoted identifier / keyword
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i
      i += 1
      while (i < len) {
        const cur = trimmed[i]!
        if (
          (cur >= 'a' && cur <= 'z')
          || (cur >= 'A' && cur <= 'Z')
          || (cur >= '0' && cur <= '9')
          || cur === '_'
        ) {
          i += 1
        } else {
          break
        }
      }
      const word = trimmed.slice(start, i).toUpperCase()
      const followedByParen = isNextNonSpaceOpenParen(trimmed, i)
      if (isForbiddenSqlIdentifier(word, followedByParen)) {
        throw new ComputeError(
          'TRUSTED_SQL_FORBIDDEN',
          `Forbidden SQL keyword or external-access function "${word}" is blocked in TrustedSqlProvider`,
          403,
        )
      }
      keywords.push(word)
      continue
    }

    i += 1
  }

  const firstKeyword = keywords[0]
  if (firstKeyword !== 'SELECT' && firstKeyword !== 'WITH') {
    throw new ComputeError(
      'TRUSTED_SQL_FORBIDDEN',
      `Trusted SQL transformation must start with SELECT or WITH (got "${firstKeyword ?? 'empty'}")`,
      400,
    )
  }
  if (firstKeyword === 'WITH' && !keywords.includes('SELECT')) {
    throw new ComputeError(
      'TRUSTED_SQL_FORBIDDEN',
      'Trusted SQL CTE must contain a SELECT projection',
      400,
    )
  }

  return trimmed
}

type ExportColumnType = 'VARCHAR' | 'BIGINT' | 'INTEGER' | 'DOUBLE' | 'BOOLEAN'

function mapDuckDbDeclaredType(rawType: string | undefined): ExportColumnType | undefined {
  if (rawType === undefined) return undefined
  const upper = rawType.trim().toUpperCase()
  if (upper === 'BOOLEAN' || upper === 'BOOL') return 'BOOLEAN'
  if (upper === 'BIGINT' || upper === 'INT8' || upper === 'LONG' || upper === 'UBIGINT') return 'BIGINT'
  if (
    upper === 'INTEGER'
    || upper === 'INT'
    || upper === 'INT4'
    || upper === 'SMALLINT'
    || upper === 'TINYINT'
    || upper === 'UINTEGER'
  ) {
    return 'INTEGER'
  }
  if (
    upper === 'DOUBLE'
    || upper === 'FLOAT'
    || upper === 'FLOAT4'
    || upper === 'FLOAT8'
    || upper === 'REAL'
    || upper.startsWith('DECIMAL')
    || upper.startsWith('NUMERIC')
  ) {
    return 'DOUBLE'
  }
  if (upper === 'VARCHAR' || upper === 'TEXT' || upper === 'STRING') return 'VARCHAR'
  return undefined
}

function inferDuckDbType(values: readonly unknown[]): ExportColumnType {
  let sawBool = false
  let sawInt = false
  let sawFloat = false
  let sawOther = false

  for (const v of values) {
    if (v === null || v === undefined) continue
    if (typeof v === 'boolean') sawBool = true
    else if (typeof v === 'number' && Number.isFinite(v)) {
      if (Number.isInteger(v)) sawInt = true
      else sawFloat = true
    } else {
      sawOther = true
    }
  }

  if (sawOther) return 'VARCHAR'
  if (sawBool && !sawInt && !sawFloat) return 'BOOLEAN'
  if (sawFloat && !sawBool) return 'DOUBLE'
  if (sawInt && !sawBool) return 'BIGINT'
  return 'VARCHAR'
}

function coerceCell(value: unknown, type: ExportColumnType): DuckDbParamValue {
  if (value === null || value === undefined) return null
  if (type === 'BOOLEAN') return Boolean(value)
  if (type === 'BIGINT' || type === 'INTEGER' || type === 'DOUBLE') {
    if (typeof value === 'bigint') {
      const asNum = Number(value)
      return Number.isSafeInteger(asNum) ? asNum : value.toString()
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length === 0) return null
      const n = Number(trimmed)
      if (Number.isFinite(n) && (type === 'DOUBLE' || Number.isSafeInteger(n))) return n
      return trimmed
    }
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function buildInputLoaderSql(absPath: string, format: string): string {
  const escaped = escapeSqlLiteral(toDuckDbPath(absPath))
  const lowerFormat = format.toLowerCase()
  const ext = extname(absPath).toLowerCase()
  if (lowerFormat === 'parquet' || ext === '.parquet') {
    return `read_parquet(${escaped})`
  }
  if (lowerFormat === 'csv' || ext === '.csv') {
    return `read_csv_auto(${escaped}, header = true)`
  }
  if (
    lowerFormat === 'json'
    || lowerFormat === 'ndjson'
    || lowerFormat === 'jsonl'
    || ext === '.json'
    || ext === '.ndjson'
    || ext === '.jsonl'
  ) {
    return `read_json_auto(${escaped})`
  }
  throw new ComputeError(
    'TRUSTED_SQL_UNSUPPORTED_INPUT_FORMAT',
    `Unsupported input format "${format}" for TrustedSqlProvider (expected parquet, csv, json, or ndjson)`,
    400,
  )
}

function quoteCol(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

interface TrustedSqlAttemptState {
  status: ComputeExecutionStatus
  cancelled: boolean
  timedOut: boolean
  activeConn?: ActiveDuckDbConnection | undefined
  donePromise: Promise<void>
}

export interface TrustedSqlProviderOptions {
  readonly maxRetainedAttempts?: number
}

/**
 * Controlled DuckDB SQL transformation provider (`kind: 'trusted-sql'`).
 *
 * Security model:
 * - NEVER touches Operational SQLite.
 * - Phase A opens an isolated `:memory:` DuckDB instance, loads ONLY explicitly authorized input
 *   snapshots into temp tables, sets bounded resources (`memory_limit = '256MB'`, `threads = 1`),
 *   locks the engine (`enable_external_access = false`, `allow_unsigned_extensions = false`,
 *   `lock_configuration = true`), enforces `timeoutMs` & active `cancel()` via `conn.interrupt()`,
 *   and runs strictly validated `SELECT` / `WITH ... SELECT` SQL wrapped with `LIMIT`.
 * - Phase B exports verified rows via direct DuckDB `COPY (... FROM read_json(...)) TO '...' (FORMAT PARQUET)`
 *   inside `outputDir` with zero user SQL, computes SHA-256, and emits `job-output.json`.
 */
export class TrustedSqlProvider implements ComputeProvider {
  readonly kind = 'trusted-sql' as const
  readonly #maxRetainedAttempts: number
  readonly #attempts = new Map<string, TrustedSqlAttemptState>()

  constructor(options?: TrustedSqlProviderOptions) {
    this.#maxRetainedAttempts = options?.maxRetainedAttempts ?? DEFAULT_MAX_RETAINED_ATTEMPTS
  }

  async capabilities(_config?: ComputeTrustProfileConfig): Promise<ComputeProviderCapability> {
    try {
      const version = await withDuckDbConnection(async (conn) => {
        const reader = await conn.runAndReadAll('SELECT version() AS v')
        const row = reader.getRowObjectsJson()[0]
        return typeof row?.v === 'string' ? row.v : 'unknown'
      })
      return {
        kind: 'trusted-sql',
        available: true,
        version: `duckdb ${version}`,
        isolationLevel: 'in-process-sandbox',
        supportsCancel: true,
        supportsStreamingLogs: true,
        allowedUnderProfiles: ['local-trusted', 'container-isolated'],
      }
    } catch (error: unknown) {
      return {
        kind: 'trusted-sql',
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        isolationLevel: 'in-process-sandbox',
        supportsCancel: true,
        supportsStreamingLogs: true,
        allowedUnderProfiles: ['local-trusted', 'container-isolated'],
      }
    }
  }

  async submit(context: ComputeExecutionContext): Promise<ComputeExecutionHandle> {
    const rawSql = context.spec.program.inlineScript
      ?? (typeof context.spec.parameters.sql === 'string' ? context.spec.parameters.sql : undefined)
    if (rawSql === undefined) {
      throw new ComputeError(
        'TRUSTED_SQL_MISSING',
        'TrustedSqlProvider requires SQL in program.inlineScript or parameters.sql',
        400,
      )
    }

    const validatedSql = validateTrustedTransformSql(rawSql)

    const handle: ComputeExecutionHandle = {
      jobId: context.jobId,
      attemptId: context.attemptId,
      attemptNumber: context.attemptNumber,
      providerKind: 'trusted-sql',
      workDir: context.workDir,
      outputDir: context.outputDir,
      stdoutPath: context.stdoutPath,
      stderrPath: context.stderrPath,
    }

    const state: TrustedSqlAttemptState = {
      status: { state: 'starting' },
      cancelled: false,
      timedOut: false,
      donePromise: Promise.resolve(),
    }
    this.#attempts.set(context.attemptId, state)
    evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)

    state.donePromise = this.#execute(context, validatedSql, state)
    return handle
  }

  async #execute(
    context: ComputeExecutionContext,
    validatedSql: string,
    state: TrustedSqlAttemptState,
  ): Promise<void> {
    const emitLog = async (stream: 'stdout' | 'stderr', line: string): Promise<void> => {
      await appendComputeLogChunk({
        workDir: context.workDir,
        stdoutPath: context.stdoutPath,
        stderrPath: context.stderrPath,
        stream,
        chunk: `${line}\n`,
      })
    }

    const timeoutHandle = setTimeout(() => {
      if (state.cancelled) return
      state.timedOut = true
      interruptConnection(state.activeConn)
    }, context.timeoutMs)
    timeoutHandle.unref()

    const stageNdjsonPath = resolve(context.workDir, '.trusted-sql-export.ndjson')
    let wroteStageNdjson = false

    try {
      state.status = { state: 'running' }
      context.onStatusChange?.(state.status)

      await emitLog(
        'stdout',
        `[trusted-sql] Loading ${context.authorizedInputs.length} authorized snapshot(s) into isolated DuckDB sandbox`,
      )

      // Phase A: Isolated read-only query phase (resource-capped & external access disabled before user SQL)
      const queryResult = await withDuckDbConnection(async (conn) => {
        state.activeConn = conn
        try {
          if (state.cancelled) {
            throw new ComputeError('COMPUTE_CANCELLED', 'Trusted SQL job cancelled before execution', 400)
          }
          if (state.timedOut) {
            throw new ComputeError('COMPUTE_TIMEOUT', `Trusted SQL job timed out after ${context.timeoutMs}ms`, 400)
          }

          await conn.run(`SET memory_limit = '${DUCKDB_MEMORY_LIMIT}'`)
          await conn.run('SET threads = 1')

          const aliases = new Set<string>()
          for (let idx = 0; idx < context.authorizedInputs.length; idx += 1) {
            const inputFile = context.authorizedInputs[idx]!
            const tableName = `input_${idx}`
            const loaderSql = buildInputLoaderSql(inputFile.absPath, inputFile.format)
            await conn.run(`CREATE TEMP TABLE ${tableName} AS SELECT * FROM ${loaderSql}`)
            aliases.add(tableName)

            const alias = sanitizeSqlAlias(inputFile.assetId)
            if (alias !== undefined && !aliases.has(alias)) {
              await conn.run(`CREATE TEMP VIEW "${alias}" AS SELECT * FROM ${tableName}`)
              aliases.add(alias)
            }
            if (idx === 0 && !aliases.has('input')) {
              await conn.run(`CREATE TEMP VIEW input AS SELECT * FROM ${tableName}`)
              aliases.add('input')
            }
          }

          // Lockdown BEFORE running any user-supplied SQL
          await conn.run('SET enable_external_access = false')
          await conn.run('SET allow_unsigned_extensions = false')
          await conn.run('SET lock_configuration = true')

          const declaredTypes = new Map<string, ExportColumnType>()
          try {
            const describeReader = await conn.runAndReadAll(`DESCRIBE (${validatedSql})`)
            for (const descRow of describeReader.getRowObjectsJson()) {
              const colName = typeof descRow.column_name === 'string' ? descRow.column_name : undefined
              const colType = typeof descRow.column_type === 'string' ? descRow.column_type : undefined
              const mapped = mapDuckDbDeclaredType(colType)
              if (colName !== undefined && mapped !== undefined) {
                declaredTypes.set(colName, mapped)
              }
            }
          } catch {
            // Fallback to value-based type inference if DESCRIBE is unsupported for a specific expression
          }

          // Cap row materialization inside DuckDB BEFORE transferring rows into Node.js memory
          const boundedSql = `SELECT * FROM (${validatedSql}) AS _cm_result LIMIT ${MAX_RESULT_ROWS + 1}`
          const reader = await conn.runAndReadAll(boundedSql)
          const columns = reader.columnNames()
          const rawRows = reader.getRowObjectsJson()
          if (rawRows.length > MAX_RESULT_ROWS) {
            throw new ComputeError(
              'TRUSTED_SQL_ROW_LIMIT_EXCEEDED',
              `Trusted SQL result exceeded maximum row budget (${MAX_RESULT_ROWS})`,
              422,
            )
          }
          return { columns, declaredTypes, rows: rawRows }
        } finally {
          state.activeConn = undefined
        }
      })

      if (state.cancelled) {
        await emitLog('stderr', '[trusted-sql] Cancelled by request')
        state.status = {
          state: 'cancelled',
          errorCode: 'COMPUTE_CANCELLED',
          errorMessage: 'Trusted SQL job cancelled by request',
          finishedAt: new Date().toISOString(),
        }
        context.onStatusChange?.(state.status)
        return
      }
      if (state.timedOut) {
        await emitLog('stderr', `[trusted-sql] Timed out after ${context.timeoutMs}ms`)
        state.status = {
          state: 'failed',
          exitCode: 1,
          errorCode: 'COMPUTE_TIMEOUT',
          errorMessage: `Trusted SQL job timed out after ${context.timeoutMs}ms`,
          finishedAt: new Date().toISOString(),
        }
        context.onStatusChange?.(state.status)
        return
      }

      const outputRelPath = safeRelativePosixPathSchema.parse(
        typeof context.spec.parameters.outputPath === 'string'
          ? context.spec.parameters.outputPath
          : (context.spec.expectedOutputs[0]?.path ?? 'output.parquet'),
      )
      const targetPath = resolve(context.outputDir, ...outputRelPath.split('/'))
      await mkdir(dirname(targetPath), { recursive: true })

      // Phase B: Trusted export of result rows via single DuckDB COPY statement (zero row-by-row INSERTs)
      const colSpecs = queryResult.columns.map((name) => {
        const declared = queryResult.declaredTypes.get(name)
        if (declared !== undefined) return { name, type: declared }
        const values = queryResult.rows.map(row => row[name])
        return { name, type: inferDuckDbType(values) }
      })

      if (colSpecs.length > 0 && queryResult.rows.length > 0) {
        const ndjsonLines = queryResult.rows.map((row) => {
          const obj: Record<string, DuckDbParamValue> = {}
          for (const col of colSpecs) {
            obj[col.name] = coerceCell(row[col.name], col.type)
          }
          return JSON.stringify(obj)
        })
        await writeFile(stageNdjsonPath, `${ndjsonLines.join('\n')}\n`, 'utf8')
        wroteStageNdjson = true
      }

      await withDuckDbConnection(async (conn) => {
        state.activeConn = conn
        try {
          await conn.run(`SET memory_limit = '${DUCKDB_MEMORY_LIMIT}'`)
          await conn.run('SET threads = 1')

          const targetLiteral = escapeSqlLiteral(toDuckDbPath(targetPath))
          if (colSpecs.length === 0) {
            await conn.run('CREATE TEMP TABLE __cm_out ("_empty" VARCHAR)')
            await conn.run(`COPY __cm_out TO ${targetLiteral} (FORMAT PARQUET, COMPRESSION ZSTD)`)
            return
          }

          if (queryResult.rows.length === 0) {
            const ddl = colSpecs.map(c => `${quoteCol(c.name)} ${c.type}`).join(', ')
            await conn.run(`CREATE TEMP TABLE __cm_out (${ddl})`)
            await conn.run(`COPY __cm_out TO ${targetLiteral} (FORMAT PARQUET, COMPRESSION ZSTD)`)
            return
          }

          const stageLiteral = escapeSqlLiteral(toDuckDbPath(stageNdjsonPath))
          const columnsMap = colSpecs
            .map(c => `${escapeSqlLiteral(c.name)}: ${escapeSqlLiteral(c.type)}`)
            .join(', ')
          const selectCols = colSpecs.map(c => quoteCol(c.name)).join(', ')
          await conn.run(
            `COPY (SELECT ${selectCols} FROM read_json(${stageLiteral}, format = 'newline_delimited', columns = {${columnsMap}})) TO ${targetLiteral} (FORMAT PARQUET, COMPRESSION ZSTD)`,
          )
        } finally {
          state.activeConn = undefined
        }
      })

      // Re-verify containment & compute exact digest
      const containedTarget = resolveContainedOutputFile(context.outputDir, outputRelPath)
      const { sha256, byteLength } = await computeFileSha256AndSize(containedTarget)

      const nowIso = new Date().toISOString()
      const outputAssetId = safeSingleSegmentIdSchema.parse(
        typeof context.spec.parameters.outputAssetId === 'string'
          ? context.spec.parameters.outputAssetId
          : `compute-sql-${context.jobId.slice(0, 12)}`,
      )
      const outputAssetVersion = safeSingleSegmentVersionSchema.parse(
        typeof context.spec.parameters.outputAssetVersion === 'string'
          ? context.spec.parameters.outputAssetVersion
          : '1.0.0',
      )

      const anyControlled = context.authorizedInputs.some(i => i.classification === 'controlled-deidentified')
      const anyDeidentified = context.authorizedInputs.some(
        i => i.classification === 'public-deidentified' || i.classification === 'controlled-deidentified',
      )
      const anyReferenceLicensed = context.authorizedInputs.some(i => i.classification === 'reference-licensed')
      const classification = anyControlled
        ? 'controlled-deidentified'
        : anyDeidentified
          ? 'public-deidentified'
          : anyReferenceLicensed
            ? 'reference-licensed'
            : 'synthetic'

      const nature = propagateOutputNature(context.authorizedInputs)
      const origin = classification === 'synthetic'
        ? (nature === 'reference' ? 'reference-standard' : 'authored-synthetic')
        : classification === 'reference-licensed'
          ? 'reference-standard'
          : 'open-dataset'

      const contractRef = typeof context.spec.parameters.contractRef === 'string'
        && context.spec.parameters.contractRef.trim().length > 0
        ? context.spec.parameters.contractRef.trim()
        : undefined

      const rawOutputAsset: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: outputAssetId,
        version: outputAssetVersion,
        category: 'research',
        packKind: 'dataset-package',
        title: context.spec.title,
        description: `Trusted SQL Parquet output produced by Compute Job ${context.jobId}`,
        classification,
        origin,
        nature,
        source: {
          publisher: 'ClinMesh Compute Runtime (TrustedSqlProvider)',
          sourceId: `compute-job:${context.jobId}`,
          retrievedAt: nowIso,
        },
        license: {
          id: anyControlled ? 'Controlled-Access-Internal' : 'CC0-1.0',
          redistribution: !anyControlled,
        },
        ...(classification === 'public-deidentified' || classification === 'controlled-deidentified'
          ? {
              deidentification: {
                attestedBy: 'clinmesh-compute-trusted-sql',
                attestedAt: nowIso,
                method: 'inherited-from-verified-deidentified-inputs',
                noDirectIdentifiers: true as const,
              },
            }
          : {}),
        storage: {
          format: 'parquet',
          uri: outputRelPath,
          sha256,
          byteLength,
        },
        ...(contractRef !== undefined ? { contractRef } : {}),
        lineage: {
          recipeId: 'trusted-sql',
          recipeVersion: context.spec.schemaVersion,
          parentAssetIds: context.authorizedInputs.map(i => i.assetId),
          snapshotId: `producerJobId:${context.jobId}`,
        },
        createdAt: nowIso,
      })

      const minRows = typeof context.spec.parameters.minRows === 'number'
        ? Math.max(0, Math.floor(context.spec.parameters.minRows))
        : 0
      const passedQuality = queryResult.rows.length >= minRows

      const outputLayer = context.spec.expectedOutputs[0]?.layer ?? 'silver'
      const manifest: ComputeJobOutputManifest = {
        schemaVersion: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
        jobId: context.jobId,
        assets: [rawOutputAsset],
        files: [
          {
            path: outputRelPath,
            sha256,
            byteLength,
            layer: outputLayer,
            mediaType: 'application/vnd.apache.parquet',
          },
        ],
        lineageEdges: context.authorizedInputs.map(inp => ({
          parentAssetId: inp.assetId,
          parentVersion: inp.version,
          childAssetId: outputAssetId,
          childVersion: outputAssetVersion,
          snapshotId: `producerJobId:${context.jobId}`,
        })),
        qualitySummary: {
          passed: passedQuality,
          recordCount: queryResult.rows.length,
          errorCount: passedQuality ? 0 : 1,
          warningCount: 0,
          notes: passedQuality
            ? `Wrote ${queryResult.rows.length} row(s) to ${outputRelPath}`
            : `Row count ${queryResult.rows.length} is below required minRows ${minRows}`,
        },
      }

      await writeFile(
        resolve(context.outputDir, 'job-output.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
        'utf8',
      )

      await emitLog(
        'stdout',
        `[trusted-sql] Completed: ${queryResult.rows.length} row(s), sha256=${sha256.slice(0, 16)}...`,
      )

      state.status = {
        state: 'completed',
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      }
      context.onStatusChange?.(state.status)
    } catch (error: unknown) {
      const finishedAt = new Date().toISOString()
      if (state.cancelled) {
        await emitLog('stderr', '[trusted-sql] Cancelled by request')
        state.status = {
          state: 'cancelled',
          errorCode: 'COMPUTE_CANCELLED',
          errorMessage: 'Trusted SQL job cancelled by request',
          finishedAt,
        }
        context.onStatusChange?.(state.status)
        return
      }
      if (state.timedOut) {
        const message = `Trusted SQL job timed out after ${context.timeoutMs}ms`
        await emitLog('stderr', `[trusted-sql] Timed out: ${message}`)
        state.status = {
          state: 'failed',
          exitCode: 1,
          errorCode: 'COMPUTE_TIMEOUT',
          errorMessage: message,
          finishedAt,
        }
        context.onStatusChange?.(state.status)
        return
      }

      const errorCode = error instanceof ComputeError ? error.code : 'TRUSTED_SQL_EXECUTION_FAILED'
      const errorMessage = error instanceof Error ? error.message : String(error)
      await emitLog('stderr', `[trusted-sql] Failed (${errorCode}): ${errorMessage}`)
      state.status = {
        state: 'failed',
        exitCode: 1,
        errorCode,
        errorMessage,
        finishedAt,
      }
      context.onStatusChange?.(state.status)
    } finally {
      clearTimeout(timeoutHandle)
      if (wroteStageNdjson) {
        await unlink(stageNdjsonPath).catch(() => undefined)
      }
      evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)
    }
  }

  async status(handle: ComputeExecutionHandle): Promise<ComputeExecutionStatus> {
    return this.#attempts.get(handle.attemptId)?.status ?? { state: 'failed', errorCode: 'ATTEMPT_UNKNOWN' }
  }

  async logs(
    handle: ComputeExecutionHandle,
    cursor = 0,
    options?: { readonly limit?: number; readonly stream?: ComputeLogStream },
  ): Promise<ComputeJobLogBatch> {
    return readComputeJobLogs({
      jobId: handle.jobId,
      attemptNumber: handle.attemptNumber,
      workDir: handle.workDir,
      stdoutPath: handle.stdoutPath,
      stderrPath: handle.stderrPath,
      cursor,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.stream !== undefined ? { stream: options.stream } : {}),
    })
  }

  async cancel(handle: ComputeExecutionHandle): Promise<{ readonly cancelled: boolean; readonly reason?: string }> {
    const state = this.#attempts.get(handle.attemptId)
    if (state === undefined) return { cancelled: false, reason: 'Attempt not found' }
    if (state.status.state === 'completed' || state.status.state === 'failed' || state.status.state === 'cancelled') {
      return { cancelled: false, reason: `Attempt already in terminal state "${state.status.state}"` }
    }
    state.cancelled = true
    interruptConnection(state.activeConn)
    await state.donePromise
    return { cancelled: true }
  }

  async collect(handle: ComputeExecutionHandle): Promise<ComputeCollectedOutputs> {
    evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)
    return {
      outputDir: handle.outputDir,
      manifestPath: resolve(handle.outputDir, 'job-output.json'),
      manifestKind: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
    }
  }

  async waitForAttempt(attemptId: string): Promise<void> {
    await this.#attempts.get(attemptId)?.donePromise
  }
}
