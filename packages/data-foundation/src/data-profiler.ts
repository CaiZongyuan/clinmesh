import { extname } from 'node:path'
import {
  DATASET_PROFILE_SCHEMA_VERSION,
  columnHistogramBinSchema,
  columnProfileMetricsSchema,
  columnTopValueSchema,
  datasetProfileReportSchema,
  profileableDatasetFormatSchema,
  type ColumnHistogramBin,
  type ColumnProfileMetrics,
  type ColumnTopValue,
  type DatasetProfileReport,
  type ProfileableDatasetFormat,
} from '@clinmesh/contracts/data-sources'
import { z } from 'zod'
import type { DataCatalogStore } from './catalog.ts'
import { withDuckDbConnection } from './lakehouse/duckdb-loader.ts'
import { computeFileSha256AndSize } from './storage.ts'
import {
  DataSourceConnectorError,
  resolveContainedLocalFile,
} from './source-connector.ts'

export type DataProfilerErrorCode =
  | 'PROFILE_UNSUPPORTED_FORMAT'
  | 'PROFILE_FILE_NOT_FOUND'
  | 'PROFILE_PATH_ESCAPE'
  | 'PROFILE_EXECUTION_FAILED'

export class DataProfilerError extends Error {
  readonly code: DataProfilerErrorCode

  constructor(code: DataProfilerErrorCode, message: string, cause?: unknown) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`, cause === undefined ? undefined : { cause })
    this.name = 'DataProfilerError'
    this.code = code
  }
}

export interface ProfileDatasetFileOptions {
  readonly assetId: string
  readonly version: string
  readonly filePath: string
  readonly allowedLocalRoots: readonly string[]
  readonly protectedPaths?: readonly string[]
  readonly format?: ProfileableDatasetFormat
  readonly sha256?: string
  readonly catalog?: DataCatalogStore
  readonly forceRefresh?: boolean
  readonly now?: () => Date
}

const NUMERIC_DUCKDB_TYPE_RE =
  /^(?:TINYINT|SMALLINT|INTEGER|INT|INT2|INT4|INT8|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|FLOAT4|FLOAT8|REAL|DOUBLE|DECIMAL|NUMERIC)/i

const IDENTIFIER_COLUMN_NAME_RE =
  /(name|id|mrn|phone|mobile|tel|email|ssn|address|resident|dob|birth_?date|passport|zip|postal|note|notes|narrative|patient|hpi|complaint|姓名|身份证|手机|电话|住址|病案号|住院号|出生日期|邮箱)/i

const GLOB_METACHAR_RE = /[*?[\]]/

const HISTOGRAM_BIN_COUNT = 8
const TOP_VALUES_LIMIT = 5
const HIGH_CARDINALITY_UNIQUE_RATE_THRESHOLD = 0.8
const MAX_TOP_VALUES_DISTINCT_COUNT = 50
const MIN_K_ANONYMITY_COUNT = 2
const MAX_TOP_VALUE_CHAR_LENGTH = 64
const MAX_PROFILE_COLUMNS = 256

const describeRowSchema = z.object({
  column_name: z.string().min(1),
  column_type: z.string().min(1),
})

function escapeSqlStringLiteral(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function quoteDuckDbIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function toDuckDbPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value === 'bigint') {
    const num = Number(value)
    return Number.isFinite(num) ? num : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    const num = Number(trimmed)
    return Number.isFinite(num) ? num : undefined
  }
  return undefined
}

function parseNonNegInt(value: unknown): number {
  const num = parseFiniteNumber(value)
  if (num === undefined || num < 0) return 0
  return Math.trunc(num)
}

function roundMetric(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

export function inferProfileableFormat(
  filePath: string,
  explicitFormat?: string,
): ProfileableDatasetFormat {
  if (explicitFormat !== undefined) {
    const parsed = profileableDatasetFormatSchema.safeParse(explicitFormat.toLowerCase())
    if (parsed.success) return parsed.data
    throw new DataProfilerError(
      'PROFILE_UNSUPPORTED_FORMAT',
      `Format "${explicitFormat}" is not supported by DuckDB Data Profiler (supported: parquet, csv, csv.gz, gzip, tsv, json, ndjson, jsonl)`,
    )
  }

  const lowerPath = filePath.toLowerCase()
  if (lowerPath.endsWith('.csv.gz')) {
    return 'csv.gz'
  }

  const ext = extname(lowerPath).replace(/^\./, '')
  const parsed = profileableDatasetFormatSchema.safeParse(ext)
  if (!parsed.success || parsed.data === 'gzip') {
    throw new DataProfilerError(
      'PROFILE_UNSUPPORTED_FORMAT',
      `File extension ".${ext || '(none)'}" is not supported by DuckDB Data Profiler`,
    )
  }
  return parsed.data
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

export function isIdentifierColumnName(columnName: string): boolean {
  return IDENTIFIER_COLUMN_NAME_RE.test(columnName)
}

/**
 * Profiles a strictly contained local dataset file (Parquet / CSV / CSV.GZ / TSV / JSON / NDJSON)
 * using an isolated `:memory:` DuckDB instance (`memory_limit = '256MB'`, `threads = 1`,
 * `autoinstall_known_extensions = false`, `allow_unsigned_extensions = false`, and
 * `enable_external_access = false` immediately after loading the validated file).
 *
 * Never passes raw user SQL and redacts `topValues` for identifier/free-text columns,
 * high-cardinality columns (`uniqueRate >= 0.8` or `distinctCount > 50`), long strings (> 64 chars),
 * and k-anonymity singletons (`COUNT(*) < 2`) so no raw PII/identifiers leak into profile reports.
 */
export async function profileDatasetFile(
  options: ProfileDatasetFileOptions,
): Promise<DatasetProfileReport> {
  let realFilePath: string
  try {
    realFilePath = resolveContainedLocalFile({
      rootDir: options.filePath,
      allowedLocalRoots: options.allowedLocalRoots,
      ...(options.protectedPaths === undefined ? {} : { protectedPaths: options.protectedPaths }),
    })
  } catch (error: unknown) {
    if (error instanceof DataSourceConnectorError) {
      if (error.code === 'SOURCE_FILE_NOT_FOUND') {
        throw new DataProfilerError(
          'PROFILE_FILE_NOT_FOUND',
          `Dataset file for "${options.assetId}@${options.version}" was not found`,
          error,
        )
      }
      throw new DataProfilerError(
        'PROFILE_PATH_ESCAPE',
        `Dataset file for "${options.assetId}@${options.version}" is outside allowed local roots or is a forbidden path`,
        error,
      )
    }
    throw error
  }

  if (GLOB_METACHAR_RE.test(realFilePath)) {
    throw new DataProfilerError(
      'PROFILE_PATH_ESCAPE',
      `Dataset file path for "${options.assetId}@${options.version}" contains forbidden glob metacharacters`,
    )
  }

  const format = inferProfileableFormat(realFilePath, options.format)
  const fileDigest = options.sha256 !== undefined
    ? options.sha256.toLowerCase()
    : (await computeFileSha256AndSize(realFilePath)).sha256

  // Check DataCatalogStore cache keyed by (assetId, version, sha256) BEFORE opening DuckDB.
  if (options.catalog !== undefined && options.forceRefresh !== true) {
    const cached = options.catalog.getDatasetProfile(options.assetId, options.version, fileDigest)
    if (cached !== undefined) {
      return datasetProfileReportSchema.parse({
        ...cached,
        cached: true,
      })
    }
  }

  const startedAt = Date.now()
  const nowIso = (options.now ?? (() => new Date()))().toISOString()
  const readerSql = buildDuckDbReaderSql(format, realFilePath)

  try {
    const { rowCount, columns } = await withDuckDbConnection(async (conn) => {
      await conn.run(`SET memory_limit = '256MB'`)
      await conn.run('SET threads = 1')
      await conn.run('SET autoinstall_known_extensions = false')
      await conn.run('SET allow_unsigned_extensions = false')

      // Load the single strictly validated file into an in-memory temp table, then disable external access.
      await conn.run(`CREATE TEMP TABLE __profile_data AS SELECT * FROM ${readerSql}`)
      await conn.run('SET enable_external_access = false')

      const countReader = await conn.runAndReadAll('SELECT COUNT(*) AS row_count FROM __profile_data')
      const countRow = countReader.getRowObjectsJson()[0]
      const totalRows = parseNonNegInt(countRow?.row_count)

      const describeReader = await conn.runAndReadAll('DESCRIBE __profile_data')
      const schemaRows = describeReader.getRowObjectsJson().map(raw => describeRowSchema.parse(raw))
      if (schemaRows.length > MAX_PROFILE_COLUMNS) {
        throw new DataProfilerError(
          'PROFILE_EXECUTION_FAILED',
          `Dataset "${options.assetId}@${options.version}" exceeds maximum column count (${MAX_PROFILE_COLUMNS})`,
        )
      }
      for (const schemaRow of schemaRows) {
        if (schemaRow.column_name.includes('\0')) {
          throw new DataProfilerError(
            'PROFILE_EXECUTION_FAILED',
            `Dataset "${options.assetId}@${options.version}" contains illegal NUL byte in column name`,
          )
        }
      }

      const columnMetrics: ColumnProfileMetrics[] = []

      for (const schemaRow of schemaRows) {
        const colName = schemaRow.column_name
        const duckdbType = schemaRow.column_type
        const quotedCol = quoteDuckDbIdentifier(colName)

        const baseReader = await conn.runAndReadAll(
          `SELECT COUNT(${quotedCol}) AS non_null_count, COUNT(DISTINCT ${quotedCol}) AS distinct_count FROM __profile_data`,
        )
        const baseRow = baseReader.getRowObjectsJson()[0]
        const nonNullCount = parseNonNegInt(baseRow?.non_null_count)
        const distinctCount = parseNonNegInt(baseRow?.distinct_count)
        const nullCount = Math.max(0, totalRows - nonNullCount)
        const missingRate = totalRows > 0 ? roundMetric(Math.min(1, nullCount / totalRows)) : 0
        const uniqueRate = nonNullCount > 0 ? roundMetric(Math.min(1, distinctCount / nonNullCount)) : 0

        const isIdentifier = isIdentifierColumnName(colName)
        const isNumeric = NUMERIC_DUCKDB_TYPE_RE.test(duckdbType)

        if (isIdentifier) {
          // Never emit topValues or numeric min/max/quantiles for identifier/PII columns (e.g. numeric phone, ID card, SSN).
          columnMetrics.push(
            columnProfileMetricsSchema.parse({
              name: colName,
              duckdbType,
              rowCount: totalRows,
              nullCount,
              missingRate,
              distinctCount,
              uniqueRate,
              topValuesRedactedReason: 'identifier-column',
            }),
          )
        } else if (isNumeric) {
          let minVal: number | undefined
          let maxVal: number | undefined
          let meanVal: number | undefined
          let stddevVal: number | undefined
          let p25Val: number | undefined
          let p50Val: number | undefined
          let p75Val: number | undefined
          let histogramBins: ColumnHistogramBin[] | undefined
          let iqrOutlierCount: number | undefined

          if (nonNullCount > 0) {
            const statsReader = await conn.runAndReadAll(
              `SELECT
                 COUNT(*) AS finite_count,
                 CAST(MIN(val) AS DOUBLE) AS min_val,
                 CAST(MAX(val) AS DOUBLE) AS max_val,
                 CAST(AVG(val) AS DOUBLE) AS mean_val,
                 CAST(COALESCE(STDDEV_SAMP(val), 0.0) AS DOUBLE) AS stddev_val,
                 CAST(QUANTILE_CONT(val, 0.25) AS DOUBLE) AS p25_val,
                 CAST(QUANTILE_CONT(val, 0.50) AS DOUBLE) AS p50_val,
                 CAST(QUANTILE_CONT(val, 0.75) AS DOUBLE) AS p75_val
               FROM (
                 SELECT CAST(${quotedCol} AS DOUBLE) AS val
                 FROM __profile_data
                 WHERE ${quotedCol} IS NOT NULL
               ) sub
               WHERE NOT isnan(val) AND NOT isinf(val)`,
            )
            const statsRow = statsReader.getRowObjectsJson()[0]
            const finiteCount = parseNonNegInt(statsRow?.finite_count)
            minVal = parseFiniteNumber(statsRow?.min_val)
            maxVal = parseFiniteNumber(statsRow?.max_val)
            meanVal = parseFiniteNumber(statsRow?.mean_val)
            stddevVal = parseFiniteNumber(statsRow?.stddev_val)
            p25Val = parseFiniteNumber(statsRow?.p25_val)
            p50Val = parseFiniteNumber(statsRow?.p50_val)
            p75Val = parseFiniteNumber(statsRow?.p75_val)

            if (finiteCount > 0 && minVal !== undefined && maxVal !== undefined) {
              if (maxVal > minVal) {
                const step = (maxVal - minVal) / HISTOGRAM_BIN_COUNT
                const histReader = await conn.runAndReadAll(
                  `SELECT
                     LEAST(${HISTOGRAM_BIN_COUNT - 1}, GREATEST(0, CAST(FLOOR((val - $1) / $2) AS INTEGER))) AS bin_idx,
                     COUNT(*) AS cnt
                   FROM (
                     SELECT CAST(${quotedCol} AS DOUBLE) AS val
                     FROM __profile_data
                     WHERE ${quotedCol} IS NOT NULL
                   ) sub
                   WHERE NOT isnan(val) AND NOT isinf(val)
                   GROUP BY bin_idx
                   ORDER BY bin_idx ASC`,
                  [minVal, step],
                )
                const countsByBin = new Map<number, number>()
                for (const row of histReader.getRowObjectsJson()) {
                  const idx = parseNonNegInt(row.bin_idx)
                  countsByBin.set(idx, parseNonNegInt(row.cnt))
                }
                histogramBins = Array.from({ length: HISTOGRAM_BIN_COUNT }, (_, idx) =>
                  columnHistogramBinSchema.parse({
                    binIndex: idx,
                    lowerBound: roundMetric(minVal! + idx * step),
                    upperBound: idx === HISTOGRAM_BIN_COUNT - 1
                      ? roundMetric(maxVal!)
                      : roundMetric(minVal! + (idx + 1) * step),
                    count: countsByBin.get(idx) ?? 0,
                  }),
                )
              } else {
                histogramBins = [
                  columnHistogramBinSchema.parse({
                    binIndex: 0,
                    lowerBound: roundMetric(minVal),
                    upperBound: roundMetric(maxVal),
                    count: finiteCount,
                  }),
                ]
              }
            }

            if (p25Val !== undefined && p75Val !== undefined) {
              const iqr = p75Val - p25Val
              const lowerFence = p25Val - 1.5 * iqr
              const upperFence = p75Val + 1.5 * iqr
              const outlierReader = await conn.runAndReadAll(
                `SELECT COUNT(*) AS outlier_count
                 FROM (
                   SELECT CAST(${quotedCol} AS DOUBLE) AS val
                   FROM __profile_data
                   WHERE ${quotedCol} IS NOT NULL
                 ) sub
                 WHERE NOT isnan(val) AND NOT isinf(val)
                   AND (val < $1 OR val > $2)`,
                [lowerFence, upperFence],
              )
              iqrOutlierCount = parseNonNegInt(outlierReader.getRowObjectsJson()[0]?.outlier_count)
            }
          }

          columnMetrics.push(
            columnProfileMetricsSchema.parse({
              name: colName,
              duckdbType,
              rowCount: totalRows,
              nullCount,
              missingRate,
              distinctCount,
              uniqueRate,
              ...(minVal === undefined ? {} : { min: roundMetric(minVal) }),
              ...(maxVal === undefined ? {} : { max: roundMetric(maxVal) }),
              ...(meanVal === undefined ? {} : { mean: roundMetric(meanVal) }),
              ...(stddevVal === undefined ? {} : { stddev: roundMetric(stddevVal) }),
              ...(p25Val === undefined ? {} : { p25: roundMetric(p25Val) }),
              ...(p50Val === undefined ? {} : { p50: roundMetric(p50Val) }),
              ...(p75Val === undefined ? {} : { p75: roundMetric(p75Val) }),
              ...(histogramBins === undefined ? {} : { histogramBins }),
              ...(iqrOutlierCount === undefined ? {} : { iqrOutlierCount }),
              topValuesRedactedReason: 'numeric-column',
            }),
          )
        } else {
          // Categorical / string / boolean / temporal columns: guard against leaking
          // high-cardinality values, long free-text, or k-anonymity singletons (COUNT(*) < 2).
          let topValues: ColumnTopValue[] | undefined
          let topValuesRedactedReason:
            | 'high-cardinality'
            | 'free-text'
            | 'k-anonymity'
            | undefined

          if (
            uniqueRate >= HIGH_CARDINALITY_UNIQUE_RATE_THRESHOLD
            || distinctCount > MAX_TOP_VALUES_DISTINCT_COUNT
          ) {
            topValuesRedactedReason = 'high-cardinality'
          } else if (nonNullCount > 0) {
            const lenReader = await conn.runAndReadAll(
              `SELECT MAX(LENGTH(CAST(${quotedCol} AS VARCHAR))) AS max_len
               FROM __profile_data
               WHERE ${quotedCol} IS NOT NULL`,
            )
            const maxLen = parseNonNegInt(lenReader.getRowObjectsJson()[0]?.max_len)
            if (maxLen > MAX_TOP_VALUE_CHAR_LENGTH) {
              topValuesRedactedReason = 'free-text'
            } else {
              const topReader = await conn.runAndReadAll(
                `SELECT __cm_val, COUNT(*) AS __cm_cnt
                 FROM (
                   SELECT CAST(${quotedCol} AS VARCHAR) AS __cm_val
                   FROM __profile_data
                   WHERE ${quotedCol} IS NOT NULL
                 ) sub
                 GROUP BY __cm_val
                 HAVING COUNT(*) >= ${MIN_K_ANONYMITY_COUNT}
                 ORDER BY __cm_cnt DESC, __cm_val ASC
                 LIMIT ${TOP_VALUES_LIMIT}`,
              )
              const topRows = topReader.getRowObjectsJson()
              if (topRows.length === 0) {
                topValuesRedactedReason = 'k-anonymity'
              } else {
                topValues = topRows.map((row) => {
                  const rawVal = row.__cm_val === null || row.__cm_val === undefined ? '' : String(row.__cm_val)
                  const count = Math.max(MIN_K_ANONYMITY_COUNT, parseNonNegInt(row.__cm_cnt))
                  return columnTopValueSchema.parse({
                    value: rawVal.slice(0, MAX_TOP_VALUE_CHAR_LENGTH),
                    count,
                    ratio: roundMetric(Math.min(1, count / nonNullCount)),
                  })
                })
              }
            }
          }

          columnMetrics.push(
            columnProfileMetricsSchema.parse({
              name: colName,
              duckdbType,
              rowCount: totalRows,
              nullCount,
              missingRate,
              distinctCount,
              uniqueRate,
              ...(topValues === undefined ? {} : { topValues }),
              ...(topValuesRedactedReason === undefined ? {} : { topValuesRedactedReason }),
            }),
          )
        }
      }

      return { rowCount: totalRows, columns: columnMetrics }
    }, {
      config: {
        autoinstall_known_extensions: 'false',
        allow_unsigned_extensions: 'false',
      },
    })

    const report = datasetProfileReportSchema.parse({
      schemaVersion: DATASET_PROFILE_SCHEMA_VERSION,
      assetId: options.assetId,
      version: options.version,
      sha256: fileDigest,
      format,
      rowCount,
      columnCount: columns.length,
      columns,
      profiledAt: nowIso,
      durationMs: Math.max(0, Date.now() - startedAt),
      cached: false,
    })

    if (options.catalog !== undefined) {
      options.catalog.upsertDatasetProfile(report)
    }

    return report
  } catch (error: unknown) {
    if (error instanceof DataProfilerError) throw error
    throw new DataProfilerError(
      'PROFILE_EXECUTION_FAILED',
      `Failed to profile dataset "${options.assetId}@${options.version}"`,
      error,
    )
  }
}
