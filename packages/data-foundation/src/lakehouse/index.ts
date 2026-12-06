import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { z } from 'zod'
import {
  assetOriginSchema,
  clinMeshAssetManifestSchema,
  dataClassificationSchema,
  deidentificationAttestationSchema,
  sha256HexSchema,
  type AssetCategory,
  type AssetOrigin,
  type ClinMeshAssetManifest,
  type DataClassification,
  type DataNature,
  type DataUsagePolicy,
  type DeidentificationAttestation,
} from '@clinmesh/contracts/data-foundation'
import type { DataCatalogStore } from '../catalog.ts'
import {
  LocalFsBlobStore,
  atomicWriteFile,
  computeFileSha256AndSize,
  computeSha256Hex,
  contentAddressedBlobKey,
  type BlobStorePort,
} from '../storage.ts'
import {
  isDuckDbLoaded,
  withDuckDbConnection,
  type DuckDbConnectionLike,
  type DuckDbParamValue,
} from './duckdb-loader.ts'

export { isDuckDbLoaded, withDuckDbConnection, type DuckDbParamValue }

export type LakehouseErrorCode =
  | 'INVALID_LAKEHOUSE_QUERY'
  | 'INVALID_LAKEHOUSE_SCHEMA'
  | 'LAKEHOUSE_SNAPSHOT_NOT_FOUND'
  | 'LAKEHOUSE_SNAPSHOT_TAMPERED'
  | 'LAKEHOUSE_CLOSED'
  | 'INVALID_PARQUET_OUTPUT'

export class LakehouseError extends Error {
  readonly code: LakehouseErrorCode

  constructor(code: LakehouseErrorCode, message: string) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`)
    this.name = 'LakehouseError'
    this.code = code
  }
}

export type LakehouseEngineMode = 'native-ducklake' | 'duckdb-parquet-sqlite-catalog'

export type LakehouseColumnType = 'VARCHAR' | 'BIGINT' | 'DOUBLE' | 'BOOLEAN' | 'JSON'

export const lakehouseColumnTypeSchema = z.enum([
  'VARCHAR',
  'BIGINT',
  'DOUBLE',
  'BOOLEAN',
  'JSON',
])

export const lakehouseTableNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'Lakehouse table name must be lowercase snake_case starting with a letter')

export const lakehouseColumnNameSchema = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/, 'Lakehouse column name must be a valid SQL identifier')

export const lakehouseColumnDefSchema = z.object({
  name: lakehouseColumnNameSchema,
  type: lakehouseColumnTypeSchema,
  nullable: z.boolean().default(true),
}).strict()

export type LakehouseColumnDef = z.infer<typeof lakehouseColumnDefSchema>

export interface LakehouseTableSummary {
  readonly tableName: string
  readonly description?: string
  readonly columns: readonly LakehouseColumnDef[]
  readonly currentVersion: number
  readonly latestRowCount: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface LakehouseSnapshotRecord {
  readonly tableName: string
  readonly snapshotVersion: number
  readonly rowCount: number
  readonly columns: readonly LakehouseColumnDef[]
  readonly parquetBlobKey: string
  readonly parquetSha256: string
  readonly parquetByteLength: number
  readonly parquetRelativePath: string
  readonly parquetPath: string
  readonly engineMode: LakehouseEngineMode
  readonly recipeId?: string
  readonly recipeVersion?: string
  readonly sourceAssetId?: string
  readonly sourceAssetVersion?: string
  readonly catalogAssetId?: string
  readonly notes?: string
  readonly createdAt: string
}

export interface WriteLakehouseSnapshotOptions {
  readonly description?: string
  readonly columns?: readonly LakehouseColumnDef[]
  readonly recipeId?: string
  readonly recipeVersion?: string
  readonly sourceAssetId?: string
  readonly sourceAssetVersion?: string
  readonly parentAssetIds?: readonly string[]
  readonly classification?: DataClassification
  readonly origin?: AssetOrigin
  readonly nature?: DataNature
  readonly usagePolicy?: DataUsagePolicy
  readonly deidentification?: DeidentificationAttestation
  readonly category?: AssetCategory
  readonly notes?: string
  readonly registerAsset?: boolean
  readonly createdAt?: string
}

export interface LakehouseQueryOptions {
  readonly version?: number
  readonly columns?: readonly string[]
  readonly whereSql?: string
  readonly orderBy?: string
  readonly limit?: number
  readonly offset?: number
}

export interface LakehouseQueryResult {
  readonly tableName: string
  readonly snapshotVersion: number
  readonly timeTravelSql: string
  readonly engineMode: LakehouseEngineMode
  readonly columns: readonly LakehouseColumnDef[]
  readonly rows: readonly Readonly<Record<string, unknown>>[]
  readonly rowCount: number
  readonly totalSnapshotRows: number
}

export interface LakehouseStatus {
  readonly engineMode: LakehouseEngineMode
  readonly duckdbVersion: string
  readonly duckdbLoaded: boolean
  readonly nativeDuckLakeAvailable: boolean
  readonly catalogDatabasePath: string
  readonly lakeRootDir: string
  readonly tableCount: number
  readonly snapshotCount: number
}

export interface LakehouseEngineProbeResult {
  readonly engineMode: LakehouseEngineMode
  readonly duckdbVersion: string
  readonly nativeDuckLakeAvailable: boolean
}

export interface NativeDuckLakeSyncInput {
  readonly conn: DuckDbConnectionLike
  readonly tableName: string
  readonly stagedParquetPath: string
  readonly isFirstSnapshot: boolean
}

export interface NativeDuckLakeDropInput {
  readonly conn: DuckDbConnectionLike
  readonly tableName: string
}

export interface ClinicalLakehouseStoreOptions {
  readonly lakeRootDir?: string
  readonly catalogDatabasePath?: string
  readonly blobStore?: BlobStorePort
  readonly dataCatalog?: DataCatalogStore
  readonly preferNativeDuckLake?: boolean
  readonly allowExtensionInstall?: boolean
  readonly busyTimeoutMs?: number
  readonly probeEngine?: () => Promise<LakehouseEngineProbeResult>
  readonly syncNativeDuckLake?: (input: NativeDuckLakeSyncInput) => Promise<boolean>
  readonly dropNativeDuckLakeTable?: (input: NativeDuckLakeDropInput) => Promise<boolean>
}

const LAKEHOUSE_MIGRATIONS = [
  {
    id: '0001_initial_ducklake_sqlite_catalog',
    sql: `
      CREATE TABLE IF NOT EXISTS lakehouse_table (
        table_name TEXT PRIMARY KEY,
        description TEXT,
        columns_json TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS lakehouse_snapshot (
        table_name TEXT NOT NULL,
        snapshot_version INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        columns_json TEXT NOT NULL,
        parquet_blob_key TEXT NOT NULL,
        parquet_sha256 TEXT NOT NULL,
        parquet_byte_length INTEGER NOT NULL,
        parquet_relative_path TEXT NOT NULL,
        engine_mode TEXT NOT NULL,
        recipe_id TEXT,
        recipe_version TEXT,
        source_asset_id TEXT,
        source_asset_version TEXT,
        catalog_asset_id TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (table_name, snapshot_version),
        FOREIGN KEY (table_name) REFERENCES lakehouse_table (table_name) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_lakehouse_snapshot_created
        ON lakehouse_snapshot (table_name, snapshot_version DESC);

      CREATE TABLE IF NOT EXISTS lakehouse_snapshot_file (
        table_name TEXT NOT NULL,
        snapshot_version INTEGER NOT NULL,
        file_index INTEGER NOT NULL,
        blob_key TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        PRIMARY KEY (table_name, snapshot_version, file_index),
        FOREIGN KEY (table_name, snapshot_version)
          REFERENCES lakehouse_snapshot (table_name, snapshot_version) ON DELETE CASCADE
      ) STRICT;
    `,
  },
] as const

const persistedColumnsSchema = z.array(lakehouseColumnDefSchema)

interface TableRow {
  readonly table_name: string
  readonly description: string | null
  readonly columns_json: string
  readonly current_version: number
  readonly latest_row_count: number | null
  readonly created_at: string
  readonly updated_at: string
}

interface SnapshotRow {
  readonly table_name: string
  readonly snapshot_version: number
  readonly row_count: number
  readonly columns_json: string
  readonly parquet_blob_key: string
  readonly parquet_sha256: string
  readonly parquet_byte_length: number
  readonly parquet_relative_path: string
  readonly engine_mode: string
  readonly recipe_id: string | null
  readonly recipe_version: string | null
  readonly source_asset_id: string | null
  readonly source_asset_version: string | null
  readonly catalog_asset_id: string | null
  readonly notes: string | null
  readonly created_at: string
}

const ORDER_BY_ITEM_RE = /^([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+(ASC|DESC))?(?:\s+NULLS\s+(FIRST|LAST))?$/i

const MAX_WHERE_SQL_LENGTH = 2_000
const MAX_WHERE_TOKENS = 512
const MAX_WHERE_DEPTH = 32
const MAX_IN_LIST_ITEMS = 256

type WhereToken =
  | { readonly kind: 'ident'; readonly value: string; readonly quoted: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'op'; readonly value: '=' | '!=' | '<>' | '<' | '<=' | '>' | '>=' }
  | { readonly kind: 'lparen' }
  | { readonly kind: 'rparen' }
  | { readonly kind: 'comma' }
  | { readonly kind: 'eof' }

export interface CompiledWherePredicate {
  readonly sql: string
  readonly params: readonly DuckDbParamValue[]
}

function escapeSqlStringLiteral(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function toDuckDbPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

function quoteIdent(ident: string): string {
  const safe = lakehouseColumnNameSchema.parse(ident)
  return `"${safe}"`
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_'
}

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function tokenizeWherePredicate(whereSql: string): WhereToken[] {
  const trimmed = whereSql.trim()
  if (trimmed.length === 0) {
    throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'whereSql must not be blank')
  }
  if (trimmed.length > MAX_WHERE_SQL_LENGTH) {
    throw new LakehouseError(
      'INVALID_LAKEHOUSE_QUERY',
      `whereSql exceeds maximum allowed length (${MAX_WHERE_SQL_LENGTH})`,
    )
  }

  const tokens: WhereToken[] = []
  let i = 0
  const len = trimmed.length

  while (i < len) {
    const ch = trimmed[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (tokens.length >= MAX_WHERE_TOKENS) {
      throw new LakehouseError(
        'INVALID_LAKEHOUSE_QUERY',
        `whereSql exceeds maximum token limit (${MAX_WHERE_TOKENS})`,
      )
    }

    const next = i + 1 < len ? trimmed[i + 1] : undefined

    // Explicitly reject SQL comments & statement terminators outside string literals
    if (ch === ';') {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'whereSql must not contain semicolons')
    }
    if ((ch === '-' && next === '-') || (ch === '/' && next === '*') || (ch === '*' && next === '/')) {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'whereSql must not contain SQL comments')
    }

    // Single-quoted string literal (with '' escape)
    if (ch === '\'') {
      i += 1
      let str = ''
      let closed = false
      while (i < len) {
        const cur = trimmed[i]!
        if (cur === '\0') {
          throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'whereSql string literal must not contain NUL bytes')
        }
        if (cur === '\'') {
          if (i + 1 < len && trimmed[i + 1] === '\'') {
            str += '\''
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        str += cur
        i += 1
      }
      if (!closed) {
        throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'Unterminated string literal in whereSql')
      }
      tokens.push({ kind: 'string', value: str })
      continue
    }

    // Double-quoted column identifier
    if (ch === '"') {
      i += 1
      let ident = ''
      let closed = false
      while (i < len) {
        const cur = trimmed[i]!
        if (cur === '"') {
          i += 1
          closed = true
          break
        }
        ident += cur
        i += 1
      }
      if (!closed || !lakehouseColumnNameSchema.safeParse(ident).success) {
        throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `Invalid quoted identifier "${ident}" in whereSql`)
      }
      tokens.push({ kind: 'ident', value: ident, quoted: true })
      continue
    }

    // Numeric literal (integer or decimal, optional leading '-')
    if (isAsciiDigit(ch) || (ch === '-' && next !== undefined && isAsciiDigit(next))) {
      const start = i
      if (ch === '-') i += 1
      while (i < len && isAsciiDigit(trimmed[i]!)) i += 1
      if (i < len && trimmed[i] === '.') {
        i += 1
        if (i >= len || !isAsciiDigit(trimmed[i]!)) {
          throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'Invalid numeric literal in whereSql')
        }
        while (i < len && isAsciiDigit(trimmed[i]!)) i += 1
      }
      if (i < len && (isAsciiLetter(trimmed[i]!) || trimmed[i] === '.')) {
        throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'Malformed numeric literal in whereSql')
      }
      const rawNum = trimmed.slice(start, i)
      const parsedNum = Number(rawNum)
      if (!Number.isFinite(parsedNum)) {
        throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `Non-finite numeric literal "${rawNum}" in whereSql`)
      }
      tokens.push({ kind: 'number', value: parsedNum })
      continue
    }

    // Comparison operators
    if (ch === '!' && next === '=') {
      tokens.push({ kind: 'op', value: '!=' })
      i += 2
      continue
    }
    if (ch === '<' && next === '>') {
      tokens.push({ kind: 'op', value: '<>' })
      i += 2
      continue
    }
    if (ch === '<' && next === '=') {
      tokens.push({ kind: 'op', value: '<=' })
      i += 2
      continue
    }
    if (ch === '>' && next === '=') {
      tokens.push({ kind: 'op', value: '>=' })
      i += 2
      continue
    }
    if (ch === '=' || ch === '<' || ch === '>') {
      tokens.push({ kind: 'op', value: ch })
      i += 1
      continue
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen' })
      i += 1
      continue
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' })
      i += 1
      continue
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' })
      i += 1
      continue
    }

    // Unquoted identifier or SQL keyword
    if (isAsciiLetter(ch)) {
      const start = i
      i += 1
      while (i < len && (isAsciiLetter(trimmed[i]!) || isAsciiDigit(trimmed[i]!))) {
        i += 1
      }
      tokens.push({ kind: 'ident', value: trimmed.slice(start, i), quoted: false })
      continue
    }

    throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `Unrecognized token starting with "${ch}" in whereSql`)
  }

  tokens.push({ kind: 'eof' })
  return tokens
}

/**
 * Strictly parses a SQL WHERE filter predicate using a whitelist lexer and
 * recursive-descent parser, rejecting arbitrary functions, subqueries, comments,
 * semicolons, unknown identifiers, and unsupported operators. Emits positional
 * DuckDB parameters (`$1`, `$2`, ...) for all typed scalar literals.
 */
export function parseAndCompileWherePredicate(
  whereSql: string,
  allowedColumns: ReadonlySet<string> | ReadonlyMap<string, LakehouseColumnDef>,
): CompiledWherePredicate {
  const tokens = tokenizeWherePredicate(whereSql)
  const params: DuckDbParamValue[] = []
  let pos = 0

  const peek = (): WhereToken => tokens[pos] ?? { kind: 'eof' }
  const consume = (): WhereToken => {
    const tok = peek()
    if (pos < tokens.length) pos += 1
    return tok
  }
  const isKeyword = (tok: WhereToken, kw: string): boolean =>
    tok.kind === 'ident' && !tok.quoted && tok.value.toUpperCase() === kw

  const expectKeyword = (kw: string): void => {
    const tok = peek()
    if (!isKeyword(tok, kw)) {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `Expected keyword "${kw}" in whereSql`)
    }
    consume()
  }

  const parseLiteral = (): string => {
    const tok = peek()
    if (tok.kind === 'string') {
      consume()
      params.push(tok.value)
      return `$${params.length}`
    }
    if (tok.kind === 'number') {
      consume()
      params.push(tok.value)
      return `$${params.length}`
    }
    if (tok.kind === 'ident' && !tok.quoted) {
      const upper = tok.value.toUpperCase()
      if (upper === 'TRUE') {
        consume()
        params.push(true)
        return `$${params.length}`
      }
      if (upper === 'FALSE') {
        consume()
        params.push(false)
        return `$${params.length}`
      }
      if (upper === 'NULL') {
        consume()
        return 'NULL'
      }
    }
    throw new LakehouseError(
      'INVALID_LAKEHOUSE_QUERY',
      'Comparison right-hand side must be a typed scalar literal (string, number, boolean, or NULL)',
    )
  }

  const parseInLiteralList = (): string => {
    if (peek().kind !== 'lparen') {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'Expected "(" after IN in whereSql')
    }
    consume()
    const items: string[] = [parseLiteral()]
    while (peek().kind === 'comma') {
      consume()
      if (items.length >= MAX_IN_LIST_ITEMS) {
        throw new LakehouseError(
          'INVALID_LAKEHOUSE_QUERY',
          `IN predicate exceeds maximum allowed list length (${MAX_IN_LIST_ITEMS})`,
        )
      }
      items.push(parseLiteral())
    }
    if (peek().kind !== 'rparen') {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'Expected ")" to close IN predicate in whereSql')
    }
    consume()
    return `(${items.join(', ')})`
  }

  const parsePredicate = (): string => {
    const colTok = peek()
    if (colTok.kind !== 'ident') {
      throw new LakehouseError(
        'INVALID_LAKEHOUSE_QUERY',
        'Predicate must begin with a valid snapshot column identifier',
      )
    }
    consume()

    if (peek().kind === 'lparen') {
      throw new LakehouseError(
        'INVALID_LAKEHOUSE_QUERY',
        `Function calls are not permitted in whereSql: "${colTok.value}(...)"`,
      )
    }

    if (!allowedColumns.has(colTok.value)) {
      throw new LakehouseError(
        'INVALID_LAKEHOUSE_QUERY',
        `Unknown or disallowed column "${colTok.value}" in whereSql`,
      )
    }
    const quotedCol = quoteIdent(colTok.value)

    const opTok = peek()
    if (isKeyword(opTok, 'IS')) {
      consume()
      if (isKeyword(peek(), 'NOT')) {
        consume()
        expectKeyword('NULL')
        return `${quotedCol} IS NOT NULL`
      }
      expectKeyword('NULL')
      return `${quotedCol} IS NULL`
    }

    if (isKeyword(opTok, 'NOT')) {
      consume()
      expectKeyword('IN')
      const listSql = parseInLiteralList()
      return `${quotedCol} NOT IN ${listSql}`
    }

    if (isKeyword(opTok, 'IN')) {
      consume()
      const listSql = parseInLiteralList()
      return `${quotedCol} IN ${listSql}`
    }

    if (isKeyword(opTok, 'LIKE') || isKeyword(opTok, 'ILIKE')) {
      const kw = (consume() as Extract<WhereToken, { kind: 'ident' }>).value.toUpperCase()
      const litSql = parseLiteral()
      return `${quotedCol} ${kw} ${litSql}`
    }

    if (opTok.kind === 'op') {
      consume()
      const litSql = parseLiteral()
      return `${quotedCol} ${opTok.value} ${litSql}`
    }

    throw new LakehouseError(
      'INVALID_LAKEHOUSE_QUERY',
      `Expected comparison operator after column "${colTok.value}" in whereSql`,
    )
  }

  const parsePrimary = (depth: number): string => {
    if (depth > MAX_WHERE_DEPTH) {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `whereSql exceeds maximum nesting depth (${MAX_WHERE_DEPTH})`)
    }
    if (peek().kind === 'lparen') {
      consume()
      const inner = parseOr(depth + 1)
      if (peek().kind !== 'rparen') {
        throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'Missing closing ")" in whereSql')
      }
      consume()
      return `(${inner})`
    }
    return parsePredicate()
  }

  const parseNot = (depth: number): string => {
    if (depth > MAX_WHERE_DEPTH) {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `whereSql exceeds maximum nesting depth (${MAX_WHERE_DEPTH})`)
    }
    if (isKeyword(peek(), 'NOT')) {
      consume()
      return `NOT (${parseNot(depth + 1)})`
    }
    return parsePrimary(depth + 1)
  }

  const parseAnd = (depth: number): string => {
    let left = parseNot(depth)
    while (isKeyword(peek(), 'AND')) {
      consume()
      const right = parseNot(depth)
      left = `${left} AND ${right}`
    }
    return left
  }

  const parseOr = (depth: number): string => {
    let left = parseAnd(depth)
    while (isKeyword(peek(), 'OR')) {
      consume()
      const right = parseAnd(depth)
      left = `${left} OR ${right}`
    }
    return left
  }

  const compiledSql = parseOr(0)
  if (peek().kind !== 'eof') {
    throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'Unexpected trailing SQL tokens in whereSql')
  }

  return {
    sql: compiledSql,
    params,
  }
}

function validateOrderBySql(orderBy: string, allowedColumns: ReadonlySet<string>): string {
  const trimmed = orderBy.trim()
  if (trimmed.length === 0) {
    throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', 'orderBy must not be blank')
  }
  const parts = trimmed.split(',').map(part => part.trim())
  const normalized: string[] = []
  for (const part of parts) {
    const match = ORDER_BY_ITEM_RE.exec(part)
    if (match === null) {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `unsupported orderBy clause "${part}"`)
    }
    const col = match[1]!
    if (!allowedColumns.has(col)) {
      throw new LakehouseError('INVALID_LAKEHOUSE_QUERY', `orderBy references unknown column "${col}"`)
    }
    const dir = match[2] !== undefined ? ` ${match[2].toUpperCase()}` : ''
    const nulls = match[3] !== undefined ? ` NULLS ${match[3].toUpperCase()}` : ''
    normalized.push(`${quoteIdent(col)}${dir}${nulls}`)
  }
  return normalized.join(', ')
}

function inferColumnType(values: readonly unknown[]): LakehouseColumnType {
  let sawBoolean = false
  let sawInteger = false
  let sawFloat = false
  let sawString = false
  let sawObject = false

  for (const value of values) {
    if (value === null || value === undefined) continue
    if (typeof value === 'boolean') {
      sawBoolean = true
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      if (Number.isInteger(value)) sawInteger = true
      else sawFloat = true
    } else if (typeof value === 'string') {
      sawString = true
    } else {
      sawObject = true
    }
  }

  const kinds = Number(sawBoolean) + Number(sawInteger || sawFloat) + Number(sawString) + Number(sawObject)
  if (kinds === 0) return 'VARCHAR'
  if (kinds > 1) return sawObject ? 'JSON' : 'VARCHAR'
  if (sawObject) return 'JSON'
  if (sawBoolean) return 'BOOLEAN'
  if (sawFloat) return 'DOUBLE'
  if (sawInteger) return 'BIGINT'
  return 'VARCHAR'
}

function inferColumnsFromRows(rows: readonly Readonly<Record<string, unknown>>[]): LakehouseColumnDef[] {
  const orderedKeys: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key)
        orderedKeys.push(key)
      }
    }
  }
  if (orderedKeys.length === 0) {
    throw new LakehouseError(
      'INVALID_LAKEHOUSE_SCHEMA',
      'cannot infer columns from empty rows without explicit options.columns',
    )
  }
  return orderedKeys.map((name) => {
    const safeName = lakehouseColumnNameSchema.parse(name)
    const values = rows.map(row => row[safeName])
    const nullable = values.some(v => v === null || v === undefined)
    return {
      name: safeName,
      type: inferColumnType(values),
      nullable,
    }
  })
}

function normalizeCellForType(value: unknown, type: LakehouseColumnType): unknown {
  if (value === null || value === undefined) return null
  switch (type) {
    case 'VARCHAR':
      return typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value)
    case 'BIGINT': {
      if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
      if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
      return null
    }
    case 'DOUBLE': {
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value))) {
        return Number(value)
      }
      return null
    }
    case 'BOOLEAN':
      if (typeof value === 'boolean') return value
      if (value === 'true') return true
      if (value === 'false') return false
      return Boolean(value)
    case 'JSON':
      return typeof value === 'string' ? value : JSON.stringify(value)
  }
}

function normalizeDuckDbRow(
  row: Readonly<Record<string, unknown>>,
  columnsByName: ReadonlyMap<string, LakehouseColumnDef>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, rawValue] of Object.entries(row)) {
    if (rawValue === null || rawValue === undefined) {
      result[key] = null
      continue
    }
    const def = columnsByName.get(key)
    if (def?.type === 'BIGINT' && typeof rawValue === 'string' && /^-?\d+$/.test(rawValue)) {
      const asNum = Number(rawValue)
      result[key] = Number.isSafeInteger(asNum) ? asNum : rawValue
      continue
    }
    if (def?.type === 'DOUBLE' && typeof rawValue === 'string' && Number.isFinite(Number(rawValue))) {
      result[key] = Number(rawValue)
      continue
    }
    if (def?.type === 'JSON' && typeof rawValue === 'string') {
      try {
        result[key] = JSON.parse(rawValue)
      } catch {
        result[key] = rawValue
      }
      continue
    }
    result[key] = rawValue
  }
  return result
}

function verifyParquetMagic(bytes: Uint8Array): void {
  if (bytes.byteLength < 8) {
    throw new LakehouseError('INVALID_PARQUET_OUTPUT', 'generated Parquet file is smaller than 8 bytes')
  }
  const head = Buffer.from(bytes.subarray(0, 4)).toString('ascii')
  const tail = Buffer.from(bytes.subarray(bytes.byteLength - 4)).toString('ascii')
  if (head !== 'PAR1' || tail !== 'PAR1') {
    throw new LakehouseError(
      'INVALID_PARQUET_OUTPUT',
      `expected PAR1 Parquet magic header/footer, got "${head}"/"${tail}"`,
    )
  }
}

const PROCESS_LOCK_CHAINS = new Map<string, Promise<void>>()

async function withProcessAsyncLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = PROCESS_LOCK_CHAINS.get(lockKey) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock
  })
  const tail = previous.then(
    () => current,
    () => current,
  )
  PROCESS_LOCK_CHAINS.set(lockKey, tail)
  await previous.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (PROCESS_LOCK_CHAINS.get(lockKey) === tail) {
      PROCESS_LOCK_CHAINS.delete(lockKey)
    }
  }
}

export class ClinicalLakehouseStore {
  readonly lakeRootDir: string
  readonly catalogDatabasePath: string
  readonly blobStore: BlobStorePort
  readonly #dataCatalog: DataCatalogStore | undefined
  readonly #preferNativeDuckLake: boolean
  readonly #allowExtensionInstall: boolean
  readonly #probeEngineOverride: (() => Promise<LakehouseEngineProbeResult>) | undefined
  readonly #syncNativeDuckLakeOverride: ((input: NativeDuckLakeSyncInput) => Promise<boolean>) | undefined
  readonly #dropNativeDuckLakeTableOverride: ((input: NativeDuckLakeDropInput) => Promise<boolean>) | undefined
  readonly #db: Database.Database
  #closed = false
  #nativeSyncDegraded = false
  #engineProbeCache: LakehouseEngineProbeResult | undefined

  constructor(options: ClinicalLakehouseStoreOptions = {}) {
    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new RangeError(`busyTimeoutMs must be a non-negative integer (received ${busyTimeoutMs})`)
    }

    this.lakeRootDir = resolve(options.lakeRootDir ?? resolve(process.cwd(), '.data/lake'))
    this.catalogDatabasePath = resolve(
      options.catalogDatabasePath ?? join(this.lakeRootDir, 'catalog.ducklake.sqlite'),
    )
    mkdirSync(this.lakeRootDir, { recursive: true })
    mkdirSync(dirname(this.catalogDatabasePath), { recursive: true })

    this.blobStore = options.blobStore ?? new LocalFsBlobStore(join(this.lakeRootDir, 'blobs'))
    this.#dataCatalog = options.dataCatalog
    this.#preferNativeDuckLake = options.preferNativeDuckLake ?? true
    this.#allowExtensionInstall = options.allowExtensionInstall ?? false
    this.#probeEngineOverride = options.probeEngine
    this.#syncNativeDuckLakeOverride = options.syncNativeDuckLake
    this.#dropNativeDuckLakeTableOverride = options.dropNativeDuckLakeTable

    const db = new Database(this.catalogDatabasePath)
    try {
      db.pragma('foreign_keys = ON')
      db.pragma(`busy_timeout = ${busyTimeoutMs}`)
      db.pragma('journal_mode = WAL')
      this.#db = db
      this.#applyMigrations()
    } catch (error: unknown) {
      if (db.open) {
        try {
          db.close()
        } catch {
          // Preserve initialization error
        }
      }
      throw error
    }
  }

  get dataCatalog(): DataCatalogStore | undefined {
    return this.#dataCatalog
  }

  #assertOpen(): void {
    if (this.#closed || !this.#db.open) {
      throw new LakehouseError('LAKEHOUSE_CLOSED', 'ClinicalLakehouseStore has been closed')
    }
  }

  #applyMigrations(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS lakehouse_schema_migration (
        migration_id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT
    `)
    const lookup = this.#db.prepare('SELECT 1 FROM lakehouse_schema_migration WHERE migration_id = ?')
    const insert = this.#db.prepare(
      'INSERT INTO lakehouse_schema_migration (migration_id, applied_at) VALUES (?, ?)',
    )
    for (const migration of LAKEHOUSE_MIGRATIONS) {
      const tx = this.#db.transaction(() => {
        if (lookup.get(migration.id) !== undefined) return
        this.#db.exec(migration.sql)
        insert.run(migration.id, new Date().toISOString())
      })
      tx.immediate()
    }
  }

  async #probeEngine(): Promise<LakehouseEngineProbeResult> {
    this.#assertOpen()
    if (this.#engineProbeCache !== undefined) {
      return this.#engineProbeCache
    }
    if (this.#probeEngineOverride !== undefined) {
      const overridden = await this.#probeEngineOverride()
      this.#engineProbeCache = overridden
      return overridden
    }
    const probed = await withDuckDbConnection(async (conn) => {
      const versionReader = await conn.runAndReadAll('SELECT version() AS version')
      const versionRow = versionReader.getRowObjectsJson()[0]
      const duckdbVersion = typeof versionRow?.version === 'string' ? versionRow.version : 'unknown'

      const extReader = await conn.runAndReadAll(
        "SELECT extension_name, installed, loaded FROM duckdb_extensions() WHERE extension_name IN ('ducklake', 'sqlite', 'sqlite_scanner')",
      )
      const extRows = extReader.getRowObjectsJson()
      const installedSet = new Set(
        extRows
          .filter(row => row.installed === true || row.loaded === true)
          .map(row => String(row.extension_name)),
      )

      let nativeDuckLakeAvailable =
        this.#preferNativeDuckLake
        && installedSet.has('ducklake')
        && (installedSet.has('sqlite') || installedSet.has('sqlite_scanner'))

      if (!nativeDuckLakeAvailable && this.#preferNativeDuckLake && this.#allowExtensionInstall) {
        try {
          await conn.run('INSTALL ducklake; INSTALL sqlite; LOAD ducklake; LOAD sqlite;')
          nativeDuckLakeAvailable = true
        } catch {
          nativeDuckLakeAvailable = false
        }
      }

      const engineMode: LakehouseEngineMode = nativeDuckLakeAvailable
        ? 'native-ducklake'
        : 'duckdb-parquet-sqlite-catalog'
      return { engineMode, duckdbVersion, nativeDuckLakeAvailable }
    })
    this.#engineProbeCache = probed
    return probed
  }

  async #trySyncNativeDuckLake(
    conn: DuckDbConnectionLike,
    tableName: string,
    stagedParquetPath: string,
    isFirstSnapshot: boolean,
  ): Promise<boolean> {
    if (!this.#engineProbeCache?.nativeDuckLakeAvailable) return false
    if (this.#syncNativeDuckLakeOverride !== undefined) {
      try {
        return await this.#syncNativeDuckLakeOverride({
          conn,
          tableName,
          stagedParquetPath,
          isFirstSnapshot,
        })
      } catch {
        return false
      }
    }
    const nativeCatalogPath = toDuckDbPath(join(this.lakeRootDir, 'native.ducklake.sqlite'))
    const nativeDataPath = toDuckDbPath(join(this.lakeRootDir, 'ducklake-data'))
    mkdirSync(join(this.lakeRootDir, 'ducklake-data'), { recursive: true })
    try {
      await conn.run('LOAD ducklake; LOAD sqlite;')
      await conn.run(
        `ATTACH 'ducklake:sqlite:${nativeCatalogPath.replaceAll('\'', '\'\'')}' AS clinmesh_lake (DATA_PATH ${escapeSqlStringLiteral(nativeDataPath)})`,
      )
      const pqLiteral = escapeSqlStringLiteral(toDuckDbPath(stagedParquetPath))
      if (isFirstSnapshot) {
        await conn.run(`CREATE OR REPLACE TABLE clinmesh_lake.${quoteIdent(tableName)} AS SELECT * FROM read_parquet(${pqLiteral})`)
      } else {
        await conn.run(`DELETE FROM clinmesh_lake.${quoteIdent(tableName)}`)
        await conn.run(`INSERT INTO clinmesh_lake.${quoteIdent(tableName)} SELECT * FROM read_parquet(${pqLiteral})`)
      }
      await conn.run('DETACH clinmesh_lake')
      return true
    } catch {
      try {
        await conn.run('DETACH IF EXISTS clinmesh_lake')
      } catch {
        // Ignore cleanup failure when ATTACH never succeeded
      }
      return false
    }
  }

  async #tryDropNativeDuckLakeTable(
    conn: DuckDbConnectionLike,
    tableName: string,
  ): Promise<boolean> {
    if (!this.#engineProbeCache?.nativeDuckLakeAvailable) return false
    if (this.#dropNativeDuckLakeTableOverride !== undefined) {
      try {
        return await this.#dropNativeDuckLakeTableOverride({ conn, tableName })
      } catch {
        return false
      }
    }
    const nativeCatalogPath = toDuckDbPath(join(this.lakeRootDir, 'native.ducklake.sqlite'))
    const nativeDataPath = toDuckDbPath(join(this.lakeRootDir, 'ducklake-data'))
    mkdirSync(join(this.lakeRootDir, 'ducklake-data'), { recursive: true })
    try {
      await conn.run('LOAD ducklake; LOAD sqlite;')
      await conn.run(
        `ATTACH 'ducklake:sqlite:${nativeCatalogPath.replaceAll('\'', '\'\'')}' AS clinmesh_lake (DATA_PATH ${escapeSqlStringLiteral(nativeDataPath)})`,
      )
      await conn.run(`DROP TABLE IF EXISTS clinmesh_lake.${quoteIdent(tableName)}`)
      await conn.run('DETACH clinmesh_lake')
      return true
    } catch {
      try {
        await conn.run('DETACH IF EXISTS clinmesh_lake')
      } catch {
        // Ignore cleanup failure when ATTACH never succeeded
      }
      return false
    }
  }

  async status(): Promise<LakehouseStatus> {
    this.#assertOpen()
    const engine = await this.#probeEngine()
    const counts = this.#db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM lakehouse_table) AS table_count,
          (SELECT COUNT(*) FROM lakehouse_snapshot) AS snapshot_count`,
      )
      .get() as { table_count: number; snapshot_count: number }

    const hasFallbackLatestSnapshot = this.#db
      .prepare(
        `SELECT 1
         FROM lakehouse_table AS t
         JOIN lakehouse_snapshot AS s
           ON s.table_name = t.table_name
          AND s.snapshot_version = t.current_version
         WHERE s.engine_mode != 'native-ducklake'
         LIMIT 1`,
      )
      .get() !== undefined

    const effectiveEngineMode: LakehouseEngineMode =
      engine.nativeDuckLakeAvailable && !this.#nativeSyncDegraded && !hasFallbackLatestSnapshot
        ? 'native-ducklake'
        : 'duckdb-parquet-sqlite-catalog'

    return {
      engineMode: effectiveEngineMode,
      duckdbVersion: engine.duckdbVersion,
      duckdbLoaded: isDuckDbLoaded(),
      nativeDuckLakeAvailable: engine.nativeDuckLakeAvailable,
      catalogDatabasePath: this.catalogDatabasePath,
      lakeRootDir: this.lakeRootDir,
      tableCount: counts.table_count,
      snapshotCount: counts.snapshot_count,
    }
  }

  listTables(): LakehouseTableSummary[] {
    this.#assertOpen()
    const rows = this.#db
      .prepare(
        `SELECT
          t.table_name,
          t.description,
          t.columns_json,
          t.current_version,
          s.row_count AS latest_row_count,
          t.created_at,
          t.updated_at
        FROM lakehouse_table AS t
        LEFT JOIN lakehouse_snapshot AS s
          ON s.table_name = t.table_name
         AND s.snapshot_version = t.current_version
        ORDER BY t.table_name ASC`,
      )
      .all() as TableRow[]

    return rows.map(row => ({
      tableName: row.table_name,
      ...(row.description !== null ? { description: row.description } : {}),
      columns: persistedColumnsSchema.parse(JSON.parse(row.columns_json)),
      currentVersion: row.current_version,
      latestRowCount: row.latest_row_count ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  #mapSnapshotRow(row: SnapshotRow): LakehouseSnapshotRecord {
    const parquetPath = resolve(this.lakeRootDir, ...row.parquet_relative_path.split('/'))
    return {
      tableName: row.table_name,
      snapshotVersion: row.snapshot_version,
      rowCount: row.row_count,
      columns: persistedColumnsSchema.parse(JSON.parse(row.columns_json)),
      parquetBlobKey: row.parquet_blob_key,
      parquetSha256: sha256HexSchema.parse(row.parquet_sha256),
      parquetByteLength: row.parquet_byte_length,
      parquetRelativePath: row.parquet_relative_path,
      parquetPath,
      engineMode: row.engine_mode === 'native-ducklake'
        ? 'native-ducklake'
        : 'duckdb-parquet-sqlite-catalog',
      ...(row.recipe_id !== null ? { recipeId: row.recipe_id } : {}),
      ...(row.recipe_version !== null ? { recipeVersion: row.recipe_version } : {}),
      ...(row.source_asset_id !== null ? { sourceAssetId: row.source_asset_id } : {}),
      ...(row.source_asset_version !== null ? { sourceAssetVersion: row.source_asset_version } : {}),
      ...(row.catalog_asset_id !== null ? { catalogAssetId: row.catalog_asset_id } : {}),
      ...(row.notes !== null ? { notes: row.notes } : {}),
      createdAt: row.created_at,
    }
  }

  listSnapshots(tableNameInput: string): LakehouseSnapshotRecord[] {
    this.#assertOpen()
    const tableName = lakehouseTableNameSchema.parse(tableNameInput)
    const rows = this.#db
      .prepare(
        `SELECT *
         FROM lakehouse_snapshot
         WHERE table_name = ?
         ORDER BY snapshot_version ASC`,
      )
      .all(tableName) as SnapshotRow[]
    return rows.map(row => this.#mapSnapshotRow(row))
  }

  getSnapshot(tableNameInput: string, version?: number): LakehouseSnapshotRecord | undefined {
    this.#assertOpen()
    const tableName = lakehouseTableNameSchema.parse(tableNameInput)
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new RangeError(`Snapshot version must be a positive integer (received ${version})`)
    }
    const row = version !== undefined
      ? (this.#db
          .prepare('SELECT * FROM lakehouse_snapshot WHERE table_name = ? AND snapshot_version = ?')
          .get(tableName, version) as SnapshotRow | undefined)
      : (this.#db
          .prepare(
            `SELECT * FROM lakehouse_snapshot
             WHERE table_name = ?
             ORDER BY snapshot_version DESC
             LIMIT 1`,
          )
          .get(tableName) as SnapshotRow | undefined)
    return row !== undefined ? this.#mapSnapshotRow(row) : undefined
  }

  /**
   * Writes an immutable Apache Parquet snapshot via embedded `@duckdb/node-api`,
   * stores content-addressed bytes in `BlobStorePort`, records the snapshot in
   * the SQLite DuckLake catalog, and optionally registers lineage in `DataCatalogStore`.
   */
  async writeSnapshot(
    tableNameInput: string,
    rows: readonly Readonly<Record<string, unknown>>[],
    options: WriteLakehouseSnapshotOptions = {},
  ): Promise<LakehouseSnapshotRecord> {
    this.#assertOpen()
    const tableName = lakehouseTableNameSchema.parse(tableNameInput)
    const columns = options.columns !== undefined
      ? z.array(lakehouseColumnDefSchema).min(1).parse(options.columns)
      : inferColumnsFromRows(rows)

    const classification = dataClassificationSchema.parse(options.classification ?? 'synthetic')
    const origin = assetOriginSchema.parse(options.origin ?? 'authored-synthetic')
    const deidentification = options.deidentification !== undefined
      ? deidentificationAttestationSchema.parse(options.deidentification)
      : undefined
    const uniqueParents = [
      ...new Set([
        ...(options.sourceAssetId !== undefined ? [options.sourceAssetId] : []),
        ...(options.parentAssetIds ?? []),
      ]),
    ]

    const tableLockKey = `${this.catalogDatabasePath}::table::${tableName}`
    const nativeLockKey = `${this.catalogDatabasePath}::__native_ducklake__`

    return withProcessAsyncLock(tableLockKey, async () => {
      this.#assertOpen()
      const existingTable = this.#db
        .prepare('SELECT current_version FROM lakehouse_table WHERE table_name = ?')
        .get(tableName) as { current_version: number } | undefined
      const isFirstSnapshot = existingTable === undefined
      const createdAt = options.createdAt ?? new Date().toISOString()
      const nextVersion = (existingTable?.current_version ?? 0) + 1
      const catalogAssetId = this.#dataCatalog !== undefined && options.registerAsset !== false
        ? `lakehouse.${tableName}`
        : undefined

      const buildAssetManifest = (blobKey: string, sha256: string, byteLength: number): ClinMeshAssetManifest =>
        clinMeshAssetManifestSchema.parse({
          schemaVersion: 'clinmesh.asset.v1',
          id: catalogAssetId ?? `lakehouse.${tableName}`,
          version: `v${nextVersion}`,
          category: options.category ?? 'clinical',
          packKind: 'dataset-package',
          title: `Lakehouse Table ${tableName} (snapshot v${nextVersion})`,
          ...(options.description !== undefined ? { description: options.description } : {}),
          classification,
          origin,
          ...(options.nature !== undefined ? { nature: options.nature } : {}),
          ...(options.usagePolicy !== undefined ? { usagePolicy: options.usagePolicy } : {}),
          source: {
            publisher: 'ClinMesh Lakehouse',
            sourceId: `${tableName}@v${nextVersion}`,
          },
          license: {
            id: classification === 'controlled-deidentified'
              ? 'LicenseRef-ClinMesh-Controlled-Deidentified'
              : 'CC0-1.0',
            redistribution: classification !== 'controlled-deidentified',
          },
          ...(deidentification !== undefined ? { deidentification } : {}),
          storage: {
            format: 'parquet',
            uri: `blob://${blobKey}`,
            sha256,
            byteLength,
          },
          lineage: {
            ...(options.recipeId !== undefined ? { recipeId: options.recipeId } : {}),
            ...(options.recipeVersion !== undefined ? { recipeVersion: options.recipeVersion } : {}),
            ...(uniqueParents.length > 0 ? { parentAssetIds: uniqueParents } : {}),
            snapshotId: `${tableName}@v${nextVersion}`,
          },
          createdAt,
        })

      // Fail-closed pre-validation BEFORE any DuckDB, BlobStore, Parquet, or SQLite writes.
      const placeholderSha = '0'.repeat(64)
      buildAssetManifest(contentAddressedBlobKey(placeholderSha), placeholderSha, 0)

      const engine = await this.#probeEngine()
      let snapshotEngineMode: LakehouseEngineMode = 'duckdb-parquet-sqlite-catalog'
      const stagingDir = join(this.lakeRootDir, '.staging', `${tableName}-${randomUUID()}`)
      await mkdir(stagingDir, { recursive: true })
      const stagedParquetPath = join(stagingDir, `${tableName}.parquet`)
      const stagedJsonPath = join(stagingDir, `${tableName}.ndjson`)

      try {
        // Materialize real Apache Parquet file through embedded DuckDB.
        await withDuckDbConnection(async (conn) => {
          const colDefsSql = columns
            .map(col => `${quoteIdent(col.name)} ${col.type === 'JSON' ? 'VARCHAR' : col.type}`)
            .join(', ')

          if (rows.length === 0) {
            await conn.run(`CREATE TEMP TABLE staging_tbl (${colDefsSql})`)
          } else {
            const normalizedLines = rows.map((row) => {
              const obj: Record<string, unknown> = {}
              for (const col of columns) {
                obj[col.name] = normalizeCellForType(row[col.name], col.type)
              }
              return JSON.stringify(obj)
            })
            await writeFile(stagedJsonPath, `${normalizedLines.join('\n')}\n`, 'utf8')
            const columnsMapSql = columns
              .map(col => `${escapeSqlStringLiteral(col.name)}: ${escapeSqlStringLiteral(col.type === 'JSON' ? 'VARCHAR' : col.type)}`)
              .join(', ')
            await conn.run(
              `CREATE TEMP TABLE staging_tbl AS SELECT * FROM read_json(${escapeSqlStringLiteral(toDuckDbPath(stagedJsonPath))}, format='newline_delimited', columns={${columnsMapSql}})`,
            )
          }

          await conn.run(
            `COPY staging_tbl TO ${escapeSqlStringLiteral(toDuckDbPath(stagedParquetPath))} (FORMAT PARQUET, COMPRESSION ZSTD)`,
          )
        })

        const parquetBuf = await readFile(stagedParquetPath)
        const parquetBytes = new Uint8Array(parquetBuf.buffer, parquetBuf.byteOffset, parquetBuf.byteLength)
        verifyParquetMagic(parquetBytes)

        const sha256 = computeSha256Hex(parquetBytes)
        const byteLength = parquetBytes.byteLength
        const blobKey = contentAddressedBlobKey(sha256)

        const blobAlreadyValid = await this.blobStore.verifySha256(blobKey, sha256)
        if (!blobAlreadyValid) {
          await this.blobStore.put(blobKey, parquetBytes, {
            contentType: 'application/vnd.apache.parquet',
            expectedSha256: sha256,
          })
        }

        const parquetRelativePath = `tables/${tableName}/v${nextVersion}-${sha256.slice(0, 12)}.parquet`
        const parquetPath = resolve(this.lakeRootDir, ...parquetRelativePath.split('/'))
        await atomicWriteFile(parquetPath, parquetBytes)

        // Commit the SQLite snapshot BEFORE touching native DuckLake so catalog commit failures
        // never leave the native table ahead of SQLite; upgrade engine_mode only after native sync succeeds.
        const tx = this.#db.transaction(() => {
          if (existingTable === undefined) {
            this.#db
              .prepare(
                `INSERT INTO lakehouse_table (
                   table_name, description, columns_json, current_version, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?)`,
              )
              .run(
                tableName,
                options.description ?? null,
                JSON.stringify(columns),
                nextVersion,
                createdAt,
                createdAt,
              )
          } else {
            const updateResult = this.#db
              .prepare(
                `UPDATE lakehouse_table
                 SET description = COALESCE(?, description),
                     columns_json = ?,
                     current_version = ?,
                     updated_at = ?
                 WHERE table_name = ? AND current_version = ?`,
              )
              .run(
                options.description ?? null,
                JSON.stringify(columns),
                nextVersion,
                createdAt,
                tableName,
                existingTable.current_version,
              )
            if (updateResult.changes !== 1) {
              throw new Error(
                `LAKEHOUSE_CONCURRENT_VERSION_CONFLICT: table "${tableName}" version changed concurrently before commit`,
              )
            }
          }

          this.#db
            .prepare(
              `INSERT INTO lakehouse_snapshot (
                 table_name, snapshot_version, row_count, columns_json,
                 parquet_blob_key, parquet_sha256, parquet_byte_length, parquet_relative_path,
                 engine_mode, recipe_id, recipe_version, source_asset_id, source_asset_version,
                 catalog_asset_id, notes, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              tableName,
              nextVersion,
              rows.length,
              JSON.stringify(columns),
              blobKey,
              sha256,
              byteLength,
              parquetRelativePath,
              snapshotEngineMode,
              options.recipeId ?? null,
              options.recipeVersion ?? null,
              options.sourceAssetId ?? null,
              options.sourceAssetVersion ?? null,
              catalogAssetId ?? null,
              options.notes ?? null,
              createdAt,
            )

          this.#db
            .prepare(
              `INSERT INTO lakehouse_snapshot_file (
                 table_name, snapshot_version, file_index, blob_key, sha256, byte_length, row_count
               ) VALUES (?, ?, 0, ?, ?, ?, ?)`,
            )
            .run(tableName, nextVersion, blobKey, sha256, byteLength, rows.length)
        })
        tx.immediate()

        if (engine.nativeDuckLakeAvailable) {
          const synced = await withProcessAsyncLock(nativeLockKey, () =>
            withDuckDbConnection(conn =>
              this.#trySyncNativeDuckLake(conn, tableName, stagedParquetPath, isFirstSnapshot),
            ),
          )
          if (synced) {
            try {
              this.#db
                .prepare(
                  `UPDATE lakehouse_snapshot
                   SET engine_mode = 'native-ducklake'
                   WHERE table_name = ? AND snapshot_version = ?`,
                )
                .run(tableName, nextVersion)
              snapshotEngineMode = 'native-ducklake'
            } catch {
              this.#nativeSyncDegraded = true
            }
          } else {
            this.#nativeSyncDegraded = true
          }
        }

        if (this.#dataCatalog !== undefined && catalogAssetId !== undefined) {
          const assetManifest = buildAssetManifest(blobKey, sha256, byteLength)
          this.#dataCatalog.registerAsset(assetManifest)
          if (options.sourceAssetId !== undefined) {
            this.#dataCatalog.recordLineageEdge({
              parentAssetId: options.sourceAssetId,
              ...(options.sourceAssetVersion !== undefined ? { parentVersion: options.sourceAssetVersion } : {}),
              childAssetId: catalogAssetId,
              childVersion: `v${nextVersion}`,
              ...(options.recipeId !== undefined ? { recipeId: options.recipeId } : {}),
              ...(options.recipeVersion !== undefined ? { recipeVersion: options.recipeVersion } : {}),
              snapshotId: `${tableName}@v${nextVersion}`,
            })
          }
        }

        return {
          tableName,
          snapshotVersion: nextVersion,
          rowCount: rows.length,
          columns,
          parquetBlobKey: blobKey,
          parquetSha256: sha256,
          parquetByteLength: byteLength,
          parquetRelativePath,
          parquetPath,
          engineMode: snapshotEngineMode,
          ...(options.recipeId !== undefined ? { recipeId: options.recipeId } : {}),
          ...(options.recipeVersion !== undefined ? { recipeVersion: options.recipeVersion } : {}),
          ...(options.sourceAssetId !== undefined ? { sourceAssetId: options.sourceAssetId } : {}),
          ...(options.sourceAssetVersion !== undefined ? { sourceAssetVersion: options.sourceAssetVersion } : {}),
          ...(catalogAssetId !== undefined ? { catalogAssetId } : {}),
          ...(options.notes !== undefined ? { notes: options.notes } : {}),
          createdAt,
        }
      } finally {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      }
    })
  }

  /**
   * Removes a specific snapshot version from the SQLite catalog, deletes its
   * materialized Parquet file, reconciles `lakehouse_table.current_version`,
   * resyncs or drops the native DuckLake table when removing the current snapshot,
   * and removes the corresponding catalog asset & child lineage if registered.
   * Intended for saga/compensation rollback when a multi-stage pipeline fails.
   */
  async deleteSnapshot(tableNameInput: string, snapshotVersion: number): Promise<boolean> {
    this.#assertOpen()
    const tableName = lakehouseTableNameSchema.parse(tableNameInput)
    if (!Number.isInteger(snapshotVersion) || snapshotVersion < 1) {
      throw new RangeError(`Snapshot version must be a positive integer (received ${snapshotVersion})`)
    }
    const tableLockKey = `${this.catalogDatabasePath}::table::${tableName}`
    const nativeLockKey = `${this.catalogDatabasePath}::__native_ducklake__`

    return withProcessAsyncLock(tableLockKey, async () => {
      this.#assertOpen()
      const snapshot = this.getSnapshot(tableName, snapshotVersion)
      if (snapshot === undefined) return false

      const currentTableRow = this.#db
        .prepare('SELECT current_version FROM lakehouse_table WHERE table_name = ?')
        .get(tableName) as { current_version: number } | undefined
      const wasCurrentSnapshot = currentTableRow?.current_version === snapshotVersion

      let remainingLatestVersion: number | undefined
      const tx = this.#db.transaction(() => {
        this.#db
          .prepare('DELETE FROM lakehouse_snapshot_file WHERE table_name = ? AND snapshot_version = ?')
          .run(tableName, snapshotVersion)
        this.#db
          .prepare('DELETE FROM lakehouse_snapshot WHERE table_name = ? AND snapshot_version = ?')
          .run(tableName, snapshotVersion)

        const remainingLatest = this.#db
          .prepare(
            `SELECT snapshot_version, columns_json, created_at
             FROM lakehouse_snapshot
             WHERE table_name = ?
             ORDER BY snapshot_version DESC
             LIMIT 1`,
          )
          .get(tableName) as { snapshot_version: number; columns_json: string; created_at: string } | undefined

        if (remainingLatest === undefined) {
          this.#db.prepare('DELETE FROM lakehouse_table WHERE table_name = ?').run(tableName)
          remainingLatestVersion = undefined
        } else {
          this.#db
            .prepare(
              `UPDATE lakehouse_table
               SET current_version = ?, columns_json = ?, updated_at = ?
               WHERE table_name = ?`,
            )
            .run(
              remainingLatest.snapshot_version,
              remainingLatest.columns_json,
              remainingLatest.created_at,
              tableName,
            )
          remainingLatestVersion = remainingLatest.snapshot_version
        }
      })
      tx.immediate()

      if (this.#dataCatalog !== undefined && snapshot.catalogAssetId !== undefined) {
        this.#dataCatalog.deleteAsset(snapshot.catalogAssetId, `v${snapshotVersion}`)
        this.#dataCatalog.deleteLineageForChild(snapshot.catalogAssetId, `v${snapshotVersion}`)
      }

      await rm(snapshot.parquetPath, { force: true }).catch(() => undefined)

      if (wasCurrentSnapshot) {
        const engine = await this.#probeEngine()
        if (engine.nativeDuckLakeAvailable) {
          if (remainingLatestVersion !== undefined) {
            const remainingSnapshot = this.getSnapshot(tableName, remainingLatestVersion)
            let resynced = false
            if (remainingSnapshot !== undefined) {
              try {
                const verifiedParquetPath = await this.resolveVerifiedParquetPath(remainingSnapshot)
                resynced = await withProcessAsyncLock(nativeLockKey, () =>
                  withDuckDbConnection(conn =>
                    this.#trySyncNativeDuckLake(conn, tableName, verifiedParquetPath, true),
                  ),
                )
              } catch {
                resynced = false
              }
            }
            if (resynced) {
              try {
                this.#db
                  .prepare(
                    `UPDATE lakehouse_snapshot
                     SET engine_mode = 'native-ducklake'
                     WHERE table_name = ? AND snapshot_version = ?`,
                  )
                  .run(tableName, remainingLatestVersion)
              } catch {
                this.#nativeSyncDegraded = true
              }
            } else {
              this.#nativeSyncDegraded = true
              try {
                this.#db
                  .prepare(
                    `UPDATE lakehouse_snapshot
                     SET engine_mode = 'duckdb-parquet-sqlite-catalog'
                     WHERE table_name = ? AND snapshot_version = ?`,
                  )
                  .run(tableName, remainingLatestVersion)
              } catch {
                // Best-effort status downgrade
              }
            }
          } else {
            const dropped = await withProcessAsyncLock(nativeLockKey, () =>
              withDuckDbConnection(conn => this.#tryDropNativeDuckLakeTable(conn, tableName)),
            )
            if (!dropped) {
              this.#nativeSyncDegraded = true
            }
          }
        }
      }

      return true
    })
  }

  /**
   * Resolves a verified local Parquet file path for a snapshot, restoring from
   * `BlobStorePort` if the local staging copy was removed while verifying SHA-256.
   */
  async resolveVerifiedParquetPath(snapshot: LakehouseSnapshotRecord): Promise<string> {
    this.#assertOpen()
    if (existsSync(snapshot.parquetPath)) {
      const actual = await computeFileSha256AndSize(snapshot.parquetPath)
      if (actual.sha256 === snapshot.parquetSha256 && actual.byteLength === snapshot.parquetByteLength) {
        return snapshot.parquetPath
      }
      throw new LakehouseError(
        'LAKEHOUSE_SNAPSHOT_TAMPERED',
        `Parquet file for ${snapshot.tableName}@v${snapshot.snapshotVersion} failed SHA-256 verification`,
      )
    }
    const bytes = await this.blobStore.get(snapshot.parquetBlobKey)
    const digest = computeSha256Hex(bytes)
    if (digest !== snapshot.parquetSha256 || bytes.byteLength !== snapshot.parquetByteLength) {
      throw new LakehouseError(
        'LAKEHOUSE_SNAPSHOT_TAMPERED',
        `Blob ${snapshot.parquetBlobKey} for ${snapshot.tableName}@v${snapshot.snapshotVersion} failed SHA-256 verification`,
      )
    }
    await atomicWriteFile(snapshot.parquetPath, bytes)
    return snapshot.parquetPath
  }

  /**
   * Executes a real embedded DuckDB SQL query over a specific immutable Parquet
   * snapshot (`AT (VERSION => n)` time-travel semantics).
   */
  async queryTable(
    tableNameInput: string,
    options: LakehouseQueryOptions = {},
  ): Promise<LakehouseQueryResult> {
    this.#assertOpen()
    const tableName = lakehouseTableNameSchema.parse(tableNameInput)
    const snapshot = this.getSnapshot(tableName, options.version)
    if (snapshot === undefined) {
      throw new LakehouseError(
        'LAKEHOUSE_SNAPSHOT_NOT_FOUND',
        `snapshot ${tableName}${options.version !== undefined ? `@v${options.version}` : ''} was not found`,
      )
    }

    const limit = options.limit ?? 500
    const offset = options.offset ?? 0
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) {
      throw new RangeError(`Query limit must be an integer between 1 and 10000 (received ${limit})`)
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RangeError(`Query offset must be a non-negative integer (received ${offset})`)
    }

    const columnsByName = new Map(snapshot.columns.map(col => [col.name, col]))
    const selectedColumns = options.columns !== undefined && options.columns.length > 0
      ? options.columns.map((colName) => {
          const col = columnsByName.get(colName)
          if (col === undefined) {
            throw new LakehouseError(
              'INVALID_LAKEHOUSE_QUERY',
              `column "${colName}" does not exist on ${tableName}@v${snapshot.snapshotVersion}`,
            )
          }
          return col
        })
      : [...snapshot.columns]

    const selectProjection = selectedColumns.map(col => quoteIdent(col.name)).join(', ')
    const compiledWhere = options.whereSql !== undefined
      ? parseAndCompileWherePredicate(options.whereSql, columnsByName)
      : undefined
    const whereClause = compiledWhere !== undefined ? ` WHERE ${compiledWhere.sql}` : ''
    const orderByClause = options.orderBy !== undefined
      ? ` ORDER BY ${validateOrderBySql(options.orderBy, new Set(columnsByName.keys()))}`
      : ''

    const parquetPath = await this.resolveVerifiedParquetPath(snapshot)
    const parquetLiteral = escapeSqlStringLiteral(toDuckDbPath(parquetPath))
    const duckdbSql = `SELECT ${selectProjection} FROM __clinmesh_snapshot${whereClause}${orderByClause} LIMIT ${limit} OFFSET ${offset}`
    const timeTravelSql = `SELECT ${selectProjection} FROM ${tableName} AT (VERSION => ${snapshot.snapshotVersion})${whereClause}${orderByClause} LIMIT ${limit} OFFSET ${offset}`

    const rawRows = await withDuckDbConnection(async (conn) => {
      // Materialize ONLY the single verified snapshot into a temporary DuckDB table,
      // then lock down external access & configuration before running the filtered SELECT.
      await conn.run(`CREATE TEMP TABLE __clinmesh_snapshot AS SELECT * FROM read_parquet(${parquetLiteral})`)
      await conn.run('SET enable_external_access = false')
      await conn.run('SET lock_configuration = true')
      const reader = compiledWhere !== undefined && compiledWhere.params.length > 0
        ? await conn.runAndReadAll(duckdbSql, [...compiledWhere.params])
        : await conn.runAndReadAll(duckdbSql)
      return reader.getRowObjectsJson()
    })

    const rows = rawRows.map(row => normalizeDuckDbRow(row, columnsByName))

    return {
      tableName,
      snapshotVersion: snapshot.snapshotVersion,
      timeTravelSql,
      engineMode: snapshot.engineMode,
      columns: selectedColumns,
      rows,
      rowCount: rows.length,
      totalSnapshotRows: snapshot.rowCount,
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    if (this.#db.open) {
      this.#db.close()
    }
  }
}

export function openClinicalLakehouseStore(
  options?: ClinicalLakehouseStoreOptions,
): ClinicalLakehouseStore {
  return new ClinicalLakehouseStore(options)
}
