export type MosaicSqlGuardErrorCode =
  | 'MOSAIC_SQL_EMPTY'
  | 'MOSAIC_SQL_TOO_LONG'
  | 'MOSAIC_SQL_SYNTAX_ERROR'
  | 'MOSAIC_SQL_MULTI_STATEMENT'
  | 'MOSAIC_SQL_NOT_SELECT'
  | 'MOSAIC_SQL_RECURSIVE_FORBIDDEN'
  | 'MOSAIC_SQL_FORBIDDEN_IDENTIFIER'
  | 'MOSAIC_SQL_FORBIDDEN_TABLE'
  | 'MOSAIC_SQL_SCHEMA_QUALIFIED_FORBIDDEN'
  | 'MOSAIC_SQL_TABLE_FUNCTION_FORBIDDEN'
  | 'MOSAIC_SQL_COMMA_JOIN_FORBIDDEN'
  | 'MOSAIC_SQL_JOIN_LIMIT_EXCEEDED'

export class MosaicSqlGuardError extends Error {
  readonly code: MosaicSqlGuardErrorCode

  constructor(code: MosaicSqlGuardErrorCode, message: string) {
    super(message)
    this.name = 'MosaicSqlGuardError'
    this.code = code
  }
}

export interface ValidatedMosaicSql {
  readonly safeSql: string
  readonly declaredCtes: readonly string[]
}

const MAX_MOSAIC_SQL_LENGTH = 8_192
const MAX_MOSAIC_SQL_TOKENS = 2_048
const MAX_MOSAIC_TABLE_REFS = 4
const MAX_MOSAIC_JOINS = 2
const MAX_MOSAIC_QUERY_DEPTH = 6

const FORBIDDEN_IDENTIFIERS: ReadonlySet<string> = new Set([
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
  'DROP',
  'INSERT',
  'UPDATE',
  'DELETE',
  'ALTER',
  'MERGE',
  'TRUNCATE',
  'VACUUM',
  'CHECKPOINT',
  'FORCE',
  'SECRET',
  'SECRETS',
  'WHICH_SECRET',
  'GETVARIABLE',
  'SETVARIABLE',
  'READ_CSV',
  'READ_CSV_AUTO',
  'READ_PARQUET',
  'READ_JSON',
  'READ_JSON_AUTO',
  'READ_NDJSON',
  'READ_NDJSON_AUTO',
  'READ_TEXT',
  'READ_BLOB',
  'READ_XLSX',
  'ST_READ',
  'EXCEL_SCAN',
  'GLOB',
  'PARQUET_SCAN',
  'PARQUET_METADATA',
  'PARQUET_SCHEMA',
  'PARQUET_FILE_METADATA',
  'PARQUET_KV_METADATA',
  'CSV_SCAN',
  'JSON_SCAN',
  'ICEBERG_SCAN',
  'ICEBERG_METADATA',
  'ICEBERG_SNAPSHOTS',
  'DELTA_SCAN',
  'SQLITE_SCAN',
  'SQLITE_ATTACH',
  'POSTGRES_SCAN',
  'POSTGRES_ATTACH',
  'MYSQL_SCAN',
  'MYSQL_ATTACH',
  'HTTPFS',
  'CURRENT_SETTING',
  'CURRENT_DATABASE',
  'CURRENT_SCHEMA',
  'CURRENT_SCHEMAS',
  'CURRENT_CATALOG',
  'CURRENT_QUERY',
  'VERSION',
  'GETENV',
  'QUERY',
  'QUERY_TABLE',
  'TABLESAMPLE',
  'LATERAL',
  'PIVOT',
  'UNPIVOT',
  'PIVOT_WIDER',
  'TEST_ALL_TYPES',
  'TEST_VECTOR_TYPES',
  'TABLE',
  'VALUES',
  'CROSS',
  'RANGE',
  'REPEAT',
  'REPEAT_ROW',
  'GENERATE_SERIES',
  'GENERATE_SUBSCRIPTS',
  'UNNEST',
  'LIST_RESIZE',
  'ARRAY_RESIZE',
  'LPAD',
  'RPAD',
  'BAR',
  'RECURSIVE',
  'DESCRIBE',
  'SHOW',
  'EXPLAIN',
  'EXPLAIN_ANALYZE',
  'USE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'TRANSACTION',
  'PREPARE',
  'EXECUTE',
  'DEALLOCATE',
  'INTO',
  'SUMMARIZE',
  'PG_CATALOG',
  'INFORMATION_SCHEMA',
  'SYSTEM',
  'TEMP',
  'MAIN',
  'MEMORY',
  'SLEEP',
  'SNIFF_CSV',
  'LS',
  'SHELL',
])

const FORBIDDEN_IDENTIFIER_PREFIXES: readonly string[] = [
  'DUCKDB_',
  'PRAGMA_',
  'SQLITE_',
  'READ_',
  'WRITE_',
  'PG_',
  'ICEBERG_',
  'DELTA_',
  'POSTGRES_',
  'MYSQL_',
  'PARQUET_',
  'CSV_',
  'JSON_SCAN',
  'HTTP_',
]

const FORBIDDEN_SCHEMA_IDENTIFIERS: ReadonlySet<string> = new Set([
  'PG_CATALOG',
  'INFORMATION_SCHEMA',
  'SYSTEM',
  'TEMP',
  'MAIN',
  'MEMORY',
])

const SCALAR_FROM_FUNCTIONS: ReadonlySet<string> = new Set([
  'EXTRACT',
  'SUBSTRING',
  'SUBSTR',
  'TRIM',
  'POSITION',
  'OVERLAY',
])

const CLAUSE_TERMINATOR_KEYWORDS: ReadonlySet<string> = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'QUALIFY',
  'WINDOW',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
  'SEMI',
  'ANTI',
  'ASOF',
  'POSITIONAL',
  'ON',
  'USING',
  'FETCH',
  'FOR',
  'SELECT',
  'WITH',
  'FROM',
  'VALUES',
])

const ALLOWED_AFTER_FROM_TABLE: ReadonlySet<string> = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'QUALIFY',
  'WINDOW',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'NATURAL',
  'SEMI',
  'ANTI',
  'ASOF',
  'POSITIONAL',
  'FETCH',
])

const ALLOWED_AFTER_JOIN_TABLE: ReadonlySet<string> = new Set([
  ...ALLOWED_AFTER_FROM_TABLE,
  'ON',
  'USING',
])

const ALLOWED_AFTER_PAREN_QUERY: ReadonlySet<string> = new Set([
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'FETCH',
])

type SqlToken =
  | { readonly kind: 'ident'; readonly value: string; readonly upper: string; readonly quoted: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: string }
  | { readonly kind: 'punct'; readonly value: string }

function isAsciiLetterOrUnderscore(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_'
}

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function isIdentContinue(ch: string): boolean {
  return isAsciiLetterOrUnderscore(ch) || isAsciiDigit(ch) || ch === '$'
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v'
}

function hasForbiddenIdentifierPrefix(upper: string): boolean {
  for (const prefix of FORBIDDEN_IDENTIFIER_PREFIXES) {
    if (upper.startsWith(prefix)) return true
  }
  return false
}

function isForbiddenIdentifier(upper: string): boolean {
  return FORBIDDEN_IDENTIFIERS.has(upper) || hasForbiddenIdentifierPrefix(upper)
}

function tokenizeAndStripComments(rawSql: string): {
  readonly tokens: readonly SqlToken[]
  readonly strippedSql: string
} {
  if (rawSql.includes('\0')) {
    throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'SQL must not contain NUL bytes.')
  }
  if (rawSql.length > MAX_MOSAIC_SQL_LENGTH) {
    throw new MosaicSqlGuardError(
      'MOSAIC_SQL_TOO_LONG',
      `SQL exceeds maximum allowed length (${MAX_MOSAIC_SQL_LENGTH} characters).`,
    )
  }

  const tokens: SqlToken[] = []
  let stripped = ''
  let i = 0
  const len = rawSql.length

  while (i < len) {
    const ch = rawSql[i]!
    const next = i + 1 < len ? rawSql[i + 1] : undefined

    if (isWhitespace(ch)) {
      stripped += ch
      i += 1
      continue
    }

    // Line comment: -- ... \n
    if (ch === '-' && next === '-') {
      i += 2
      while (i < len && rawSql[i] !== '\n') {
        i += 1
      }
      stripped += ' '
      continue
    }

    // Block comment: /* ... */ (supports nesting and rejects unterminated comments)
    if (ch === '/' && next === '*') {
      i += 2
      let depth = 1
      while (i < len && depth > 0) {
        const cur = rawSql[i]!
        const nxt = i + 1 < len ? rawSql[i + 1] : undefined
        if (cur === '/' && nxt === '*') {
          depth += 1
          i += 2
        } else if (cur === '*' && nxt === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      if (depth !== 0) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unterminated block comment in SQL.')
      }
      stripped += ' '
      continue
    }

    // Stray closing block comment
    if (ch === '*' && next === '/') {
      throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unexpected closing block comment delimiter "*/".')
    }

    if (tokens.length >= MAX_MOSAIC_SQL_TOKENS) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_TOO_LONG',
        `SQL exceeds maximum allowed token count (${MAX_MOSAIC_SQL_TOKENS}).`,
      )
    }

    // Reject dollar-quoted strings ($$...$$ or $tag$...$tag$), backticks, and stray backslashes
    if (ch === '$' || ch === '`' || ch === '\\') {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_SYNTAX_ERROR',
        `Unsupported or forbidden SQL quoting character "${ch}".`,
      )
    }

    // Single-quoted string literal ('...')
    if (ch === '\'') {
      const start = i
      i += 1
      let val = ''
      let closed = false
      while (i < len) {
        const cur = rawSql[i]!
        if (cur === '\\') {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_SYNTAX_ERROR',
            'Backslash escape sequences are forbidden in Mosaic sandbox SQL.',
          )
        }
        if (cur === '\'') {
          if (i + 1 < len && rawSql[i + 1] === '\'') {
            val += '\''
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        val += cur
        i += 1
      }
      if (!closed) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unterminated string literal in SQL.')
      }
      stripped += rawSql.slice(start, i)
      tokens.push({ kind: 'string', value: val })
      continue
    }

    // Double-quoted identifier ("...")
    if (ch === '"') {
      const start = i
      i += 1
      let ident = ''
      let closed = false
      while (i < len) {
        const cur = rawSql[i]!
        if (cur === '"') {
          if (i + 1 < len && rawSql[i + 1] === '"') {
            ident += '"'
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        ident += cur
        i += 1
      }
      if (!closed) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unterminated quoted identifier in SQL.')
      }
      if (ident.trim().length === 0) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Empty double-quoted identifier in SQL.')
      }
      stripped += rawSql.slice(start, i)
      tokens.push({ kind: 'ident', value: ident, upper: ident.trim().toUpperCase(), quoted: true })
      continue
    }

    // Numeric literal
    if (isAsciiDigit(ch)) {
      const start = i
      while (i < len && isAsciiDigit(rawSql[i]!)) i += 1
      if (i < len && rawSql[i] === '.' && i + 1 < len && isAsciiDigit(rawSql[i + 1]!)) {
        i += 1
        while (i < len && isAsciiDigit(rawSql[i]!)) i += 1
      }
      if (i < len && (rawSql[i] === 'e' || rawSql[i] === 'E')) {
        let expPos = i + 1
        if (expPos < len && (rawSql[expPos] === '+' || rawSql[expPos] === '-')) expPos += 1
        if (expPos < len && isAsciiDigit(rawSql[expPos]!)) {
          i = expPos
          while (i < len && isAsciiDigit(rawSql[i]!)) i += 1
        }
      }
      if (i < len && rawSql[i] === '\'') {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_SYNTAX_ERROR',
          'Typed/escape string literals are forbidden in Mosaic sandbox SQL.',
        )
      }
      const numText = rawSql.slice(start, i)
      stripped += numText
      tokens.push({ kind: 'number', value: numText })
      continue
    }

    // Unquoted identifier or keyword
    if (isAsciiLetterOrUnderscore(ch)) {
      const start = i
      i += 1
      while (i < len && isIdentContinue(rawSql[i]!)) i += 1
      // Fail closed on PostgreSQL/DuckDB typed or escape string literals (E'...', e'...', X'...', B'...', U&'...', U&"...")
      if (
        (i < len && rawSql[i] === '\'')
        || (i + 1 < len && rawSql[i] === '&' && (rawSql[i + 1] === '\'' || rawSql[i + 1] === '"'))
      ) {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_SYNTAX_ERROR',
          'Typed/escape string literals are forbidden in Mosaic sandbox SQL.',
        )
      }
      const word = rawSql.slice(start, i)
      stripped += word
      tokens.push({ kind: 'ident', value: word, upper: word.toUpperCase(), quoted: false })
      continue
    }

    // Two-character operators / punctuation
    if (
      (ch === '!' && next === '=')
      || (ch === '<' && (next === '>' || next === '='))
      || (ch === '>' && next === '=')
      || (ch === ':' && next === ':')
      || (ch === '|' && next === '|')
      || (ch === '/' && next === '/')
    ) {
      const pair = ch + next
      stripped += pair
      tokens.push({ kind: 'punct', value: pair })
      i += 2
      continue
    }

    // Single-character punctuation / operators
    if ('(),.;*+-/%=<>[]~&|^!?:'.includes(ch)) {
      stripped += ch
      tokens.push({ kind: 'punct', value: ch })
      i += 1
      continue
    }

    throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Unsupported character "${ch}" in Mosaic SQL.`)
  }

  return { tokens, strippedSql: stripped.trim() }
}

function isUnquotedKeyword(tok: SqlToken | undefined, keyword: string): boolean {
  return tok !== undefined && tok.kind === 'ident' && !tok.quoted && tok.upper === keyword
}

function isPunct(tok: SqlToken | undefined, value: string): boolean {
  return tok !== undefined && tok.kind === 'punct' && tok.value === value
}

/**
 * Pure, fail-closed SQL validator for `/api/analytics/v1/mosaic/query`.
 *
 * Guarantees:
 * - Comment-stripped & trailing-semicolon-normalized single-statement SELECT/WITH query.
 * - Rejects stacked multi-statements, NUL bytes, unterminated comments/strings, typed/escape strings (`E'...'`, `U&'...'`), backslashes, and `WITH RECURSIVE`.
 * - Blocks all mutating/DDL/DML/pragma/file/system/amplification keywords & functions while permitting safe double-quoted clinical column names (e.g. `"temp"`, `"range"`) when NOT invoked as functions or in FROM/DDL positions.
 * - Disallows implicit comma joins, `CROSS JOIN`, `TABLESAMPLE`, `LATERAL`, parenthesized `(TABLE ...)` / `(VALUES ...)` / `(FROM ...)` / `(PIVOT ...)`, and caps total table references (`<= 4`) and explicit JOINs (`<= 2`).
 * - Verifies every `FROM` / `JOIN` target references ONLY `dataset`, a CTE declared in the query's `WITH` clause, or a validated `(SELECT ...)` subquery.
 */
export function validateMosaicSandboxSql(rawSql: string): ValidatedMosaicSql {
  const { tokens: rawTokens, strippedSql: rawStripped } = tokenizeAndStripComments(rawSql)
  if (rawTokens.length === 0) {
    throw new MosaicSqlGuardError('MOSAIC_SQL_EMPTY', 'Mosaic SQL query must not be empty.')
  }

  // Semicolon check: allow at most one optional trailing ';'
  const tokens = [...rawTokens]
  let safeSql = rawStripped
  const lastToken = tokens[tokens.length - 1]
  if (isPunct(lastToken, ';')) {
    tokens.pop()
    safeSql = safeSql.replace(/;\s*$/, '').trim()
  }
  for (const tok of tokens) {
    if (isPunct(tok, ';')) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_MULTI_STATEMENT',
        'Stacked multi-statement SQL (semicolons) is forbidden in Mosaic sandbox.',
      )
    }
  }
  if (tokens.length === 0 || safeSql.length === 0) {
    throw new MosaicSqlGuardError('MOSAIC_SQL_EMPTY', 'Mosaic SQL query must not be empty.')
  }

  // Global pass 1: check balanced parentheses & forbid dangerous keywords/functions
  // Safe double-quoted column names (e.g. "temp", "range") are allowed ONLY when not followed by '('
  // and without a forbidden system prefix; FROM/DDL positions are enforced in Pass 2.
  let parenBalance = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    if (isPunct(tok, '(')) {
      parenBalance += 1
    } else if (isPunct(tok, ')')) {
      parenBalance -= 1
      if (parenBalance < 0) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unbalanced closing parenthesis ")" in SQL.')
      }
    } else if (tok.kind === 'ident') {
      const nextTok = i + 1 < tokens.length ? tokens[i + 1] : undefined
      const isFunctionCall = isPunct(nextTok, '(')
      if (!tok.quoted) {
        if (isForbiddenIdentifier(tok.upper)) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_FORBIDDEN_IDENTIFIER',
            `Identifier "${tok.value}" is forbidden in Mosaic read-only sandbox SQL.`,
          )
        }
      } else {
        if (hasForbiddenIdentifierPrefix(tok.upper)) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_FORBIDDEN_IDENTIFIER',
            `Identifier "${tok.value}" is forbidden in Mosaic read-only sandbox SQL.`,
          )
        }
        if (isFunctionCall && isForbiddenIdentifier(tok.upper)) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_FORBIDDEN_IDENTIFIER',
            `Function "${tok.value}(...)" is forbidden in Mosaic read-only sandbox SQL.`,
          )
        }
        if (
          FORBIDDEN_SCHEMA_IDENTIFIERS.has(tok.upper)
          && isPunct(nextTok, '.')
          && i + 3 < tokens.length
          && tokens[i + 2]?.kind === 'ident'
          && isPunct(tokens[i + 3], '(')
        ) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_FORBIDDEN_IDENTIFIER',
            `Schema-qualified function "${tok.value}.*" is forbidden in Mosaic read-only sandbox SQL.`,
          )
        }
      }
    }
  }
  if (parenBalance !== 0) {
    throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unclosed parenthesis "(" in SQL.')
  }

  // Pass 2: recursive statement validator checking leading SELECT/WITH, CTE declarations,
  // FROM/JOIN targets, join/reference caps, and parenthesized set-operation branches
  const allDeclaredCtes = new Set<string>()
  let totalTableRefs = 0
  let totalJoins = 0

  function findMatchingCloseParen(openIdx: number): number {
    let depth = 0
    for (let idx = openIdx; idx < tokens.length; idx += 1) {
      if (isPunct(tokens[idx], '(')) depth += 1
      else if (isPunct(tokens[idx], ')')) {
        depth -= 1
        if (depth === 0) return idx
      }
    }
    throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unclosed parenthesis "(" in SQL.')
  }

  function validateIdentifierColumnList(openParenIdx: number, endIdx: number, label: string): number {
    const closeCols = findMatchingCloseParen(openParenIdx)
    if (closeCols >= endIdx) {
      throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Unclosed ${label} column list.`)
    }
    if (closeCols === openParenIdx + 1) {
      throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Empty ${label} column list is not allowed.`)
    }
    let pos = openParenIdx + 1
    while (pos < closeCols) {
      const colTok = tokens[pos]
      if (colTok?.kind !== 'ident') {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Expected column identifier in ${label} column list.`)
      }
      pos += 1
      if (pos < closeCols) {
        if (!isPunct(tokens[pos], ',') || pos + 1 >= closeCols) {
          throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Invalid syntax in ${label} column list.`)
        }
        pos += 1
      }
    }
    return closeCols + 1
  }

  function consumeOptionalAlias(idx: number, endIdx: number): number {
    if (idx >= endIdx) return idx
    const cur = tokens[idx]!
    let afterAliasIdx = idx
    if (isUnquotedKeyword(cur, 'AS')) {
      const aliasTok = idx + 1 < endIdx ? tokens[idx + 1] : undefined
      if (aliasTok?.kind !== 'ident') {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Expected table alias identifier after AS.')
      }
      afterAliasIdx = idx + 2
    } else if (cur.kind === 'ident' && (cur.quoted || !CLAUSE_TERMINATOR_KEYWORDS.has(cur.upper))) {
      afterAliasIdx = idx + 1
    } else {
      return idx
    }

    // Handle optional alias column list: AS alias(c1, c2) or alias(c1, c2)
    if (afterAliasIdx < endIdx && isPunct(tokens[afterAliasIdx], '(')) {
      return validateIdentifierColumnList(afterAliasIdx, endIdx, 'table alias')
    }
    return afterAliasIdx
  }

  function assertValidAfterTableFactor(cursor: number, endIdx: number, context: 'FROM' | 'JOIN'): void {
    if (cursor >= endIdx) return
    const next = tokens[cursor]!
    if (isPunct(next, ',')) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_COMMA_JOIN_FORBIDDEN',
        'Implicit comma joins in FROM clauses are forbidden in Mosaic sandbox; use explicit JOIN ... ON instead.',
      )
    }
    const allowed = context === 'JOIN' ? ALLOWED_AFTER_JOIN_TABLE : ALLOWED_AFTER_FROM_TABLE
    if (next.kind !== 'ident' || next.quoted || !allowed.has(next.upper)) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_SYNTAX_ERROR',
        `Unexpected token "${next.value}" after table target in ${context} clause.`,
      )
    }
    if (context === 'JOIN' && next.upper === 'USING') {
      if (cursor + 1 >= endIdx || !isPunct(tokens[cursor + 1], '(')) {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_SYNTAX_ERROR',
          'JOIN USING must be followed by a parenthesized column list.',
        )
      }
    }
  }

  function validateTableFactor(
    startIdx: number,
    endIdx: number,
    visibleCtes: ReadonlySet<string>,
    depth: number,
  ): number {
    if (startIdx >= endIdx) {
      throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Expected table target after FROM/JOIN.')
    }
    const tok = tokens[startIdx]!

    // Subquery table source: (SELECT ...) or (WITH ... SELECT ...)
    if (isPunct(tok, '(')) {
      const closeIdx = findMatchingCloseParen(startIdx)
      if (closeIdx >= endIdx) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unclosed subquery parenthesis in FROM/JOIN.')
      }
      const innerFirst = startIdx + 1 < closeIdx ? tokens[startIdx + 1] : undefined
      if (!isUnquotedKeyword(innerFirst, 'SELECT') && !isUnquotedKeyword(innerFirst, 'WITH')) {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_NOT_SELECT',
          'Parenthesized FROM/JOIN subquery must begin with SELECT or WITH.',
        )
      }
      validateQueryRange(startIdx + 1, closeIdx, new Set(visibleCtes), depth + 1)
      return consumeOptionalAlias(closeIdx + 1, endIdx)
    }

    // Reject file/string literal replacement scans like FROM '/etc/passwd' or FROM 'foo.parquet'
    if (tok.kind === 'string') {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_FORBIDDEN_TABLE',
        'String/file path literals are forbidden in FROM/JOIN clauses.',
      )
    }

    if (tok.kind !== 'ident') {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_FORBIDDEN_TABLE',
        'Invalid table target in FROM/JOIN clause; only "dataset" or declared CTEs are permitted.',
      )
    }

    const nextTok = startIdx + 1 < endIdx ? tokens[startIdx + 1] : undefined
    if (isPunct(nextTok, '.')) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_SCHEMA_QUALIFIED_FORBIDDEN',
        `Schema-qualified table reference "${tok.value}.*" is forbidden in Mosaic sandbox.`,
      )
    }
    if (isPunct(nextTok, '(')) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_TABLE_FUNCTION_FORBIDDEN',
        `Table-valued function "${tok.value}(...)" is forbidden in FROM/JOIN clauses.`,
      )
    }

    const normalizedName = tok.value.toLowerCase()
    if (normalizedName !== 'dataset' && !visibleCtes.has(normalizedName)) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_FORBIDDEN_TABLE',
        `Table "${tok.value}" is not permitted in Mosaic sandbox (only "dataset" or declared CTEs are allowed).`,
      )
    }

    totalTableRefs += 1
    if (totalTableRefs > MAX_MOSAIC_TABLE_REFS) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_JOIN_LIMIT_EXCEEDED',
        `Query exceeds maximum allowed table references (${MAX_MOSAIC_TABLE_REFS}) in Mosaic sandbox.`,
      )
    }

    return consumeOptionalAlias(startIdx + 1, endIdx)
  }

  function validateQueryRange(
    startIdx: number,
    endIdx: number,
    inheritedCtes: Set<string>,
    depth: number,
  ): void {
    if (depth > MAX_MOSAIC_QUERY_DEPTH) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_SYNTAX_ERROR',
        `Query exceeds maximum allowed nesting depth (${MAX_MOSAIC_QUERY_DEPTH}) in Mosaic sandbox.`,
      )
    }
    if (startIdx >= endIdx) {
      throw new MosaicSqlGuardError('MOSAIC_SQL_EMPTY', 'Empty query or subquery.')
    }
    let idx = startIdx
    const first = tokens[idx]!

    if (isPunct(first, '(')) {
      const closeIdx = findMatchingCloseParen(idx)
      if (closeIdx >= endIdx) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unclosed parenthesized query branch.')
      }
      const innerFirst = idx + 1 < closeIdx ? tokens[idx + 1] : undefined
      if (!isUnquotedKeyword(innerFirst, 'SELECT') && !isUnquotedKeyword(innerFirst, 'WITH')) {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_NOT_SELECT',
          'Parenthesized query branches must begin with SELECT or WITH.',
        )
      }
      validateQueryRange(idx + 1, closeIdx, new Set(inheritedCtes), depth + 1)
      idx = closeIdx + 1
      if (idx < endIdx) {
        const afterParen = tokens[idx]!
        if (afterParen.kind !== 'ident' || afterParen.quoted || !ALLOWED_AFTER_PAREN_QUERY.has(afterParen.upper)) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_SYNTAX_ERROR',
            `Unexpected token "${afterParen.value}" after parenthesized query branch.`,
          )
        }
      }
    } else if (isUnquotedKeyword(first, 'WITH')) {
      idx += 1
      if (idx >= endIdx) {
        throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Incomplete WITH clause.')
      }
      if (isUnquotedKeyword(tokens[idx], 'RECURSIVE')) {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_RECURSIVE_FORBIDDEN',
          'WITH RECURSIVE CTEs are forbidden in Mosaic sandbox.',
        )
      }

      // Parse one or more CTE definitions: name [(cols)] AS [[NOT] MATERIALIZED] ( subquery )
      while (idx < endIdx) {
        const cteNameTok = tokens[idx]
        if (cteNameTok?.kind !== 'ident') {
          throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Expected CTE name identifier after WITH.')
        }
        if (isForbiddenIdentifier(cteNameTok.upper)) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_FORBIDDEN_IDENTIFIER',
            `CTE name "${cteNameTok.value}" is forbidden in Mosaic read-only sandbox SQL.`,
          )
        }
        const cteName = cteNameTok.value.toLowerCase()
        idx += 1

        // Optional column list: cte(a, b)
        if (idx < endIdx && isPunct(tokens[idx], '(')) {
          idx = validateIdentifierColumnList(idx, endIdx, 'CTE')
        }

        if (idx >= endIdx || !isUnquotedKeyword(tokens[idx], 'AS')) {
          throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Expected AS after CTE name "${cteNameTok.value}".`)
        }
        idx += 1

        // Optional [NOT] MATERIALIZED
        if (idx < endIdx && isUnquotedKeyword(tokens[idx], 'NOT')) {
          idx += 1
        }
        if (idx < endIdx && isUnquotedKeyword(tokens[idx], 'MATERIALIZED')) {
          idx += 1
        }

        if (idx >= endIdx || !isPunct(tokens[idx], '(')) {
          throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Expected "(" for CTE body "${cteNameTok.value}".`)
        }
        const closeBody = findMatchingCloseParen(idx)
        if (closeBody >= endIdx) {
          throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', `Unclosed CTE body "${cteNameTok.value}".`)
        }

        // Validate CTE body with CTEs declared so far (no self-recursion)
        validateQueryRange(idx + 1, closeBody, new Set(inheritedCtes), depth + 1)
        inheritedCtes.add(cteName)
        allDeclaredCtes.add(cteName)
        idx = closeBody + 1

        if (idx < endIdx && isPunct(tokens[idx], ',')) {
          idx += 1
          continue
        }
        break
      }

      if (idx >= endIdx) {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_NOT_SELECT',
          'WITH clause in Mosaic sandbox must be followed by a SELECT statement.',
        )
      }
      if (isPunct(tokens[idx], '(')) {
        validateQueryRange(idx, endIdx, inheritedCtes, depth + 1)
        return
      }
      if (!isUnquotedKeyword(tokens[idx], 'SELECT')) {
        throw new MosaicSqlGuardError(
          'MOSAIC_SQL_NOT_SELECT',
          'WITH clause in Mosaic sandbox must be followed by a SELECT statement.',
        )
      }
    } else if (!isUnquotedKeyword(first, 'SELECT')) {
      throw new MosaicSqlGuardError(
        'MOSAIC_SQL_NOT_SELECT',
        `Only SELECT or non-recursive WITH ... SELECT queries are allowed in Mosaic sandbox (got "${first.kind === 'ident' ? first.value : first.kind}").`,
      )
    }

    // Scan remaining tokens in [idx, endIdx), tracking paren context for scalar FROM functions and subqueries
    const parenStack: Array<'scalar-from' | 'normal'> = []
    let prevTok: SqlToken | undefined

    while (idx < endIdx) {
      const tok = tokens[idx]!

      if (isPunct(tok, '(')) {
        const closeIdx = findMatchingCloseParen(idx)
        if (closeIdx >= endIdx) {
          throw new MosaicSqlGuardError('MOSAIC_SQL_SYNTAX_ERROR', 'Unclosed parenthesis in query.')
        }
        const innerFirst = idx + 1 < closeIdx ? tokens[idx + 1] : undefined
        if (isUnquotedKeyword(innerFirst, 'SELECT') || isUnquotedKeyword(innerFirst, 'WITH')) {
          validateQueryRange(idx + 1, closeIdx, new Set(inheritedCtes), depth + 1)
          prevTok = tokens[closeIdx]
          idx = closeIdx + 1
          continue
        }
        const isScalarFromFn = prevTok !== undefined
          && prevTok.kind === 'ident'
          && !prevTok.quoted
          && SCALAR_FROM_FUNCTIONS.has(prevTok.upper)
        if (!isScalarFromFn && isUnquotedKeyword(innerFirst, 'FROM')) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_NOT_SELECT',
            'Parenthesized FROM subqueries are forbidden in Mosaic sandbox; use (SELECT ... FROM ...).',
          )
        }
        parenStack.push(isScalarFromFn ? 'scalar-from' : 'normal')
        prevTok = tok
        idx += 1
        continue
      }

      if (isPunct(tok, ')')) {
        parenStack.pop()
        prevTok = tok
        idx += 1
        continue
      }

      const insideScalarFrom = parenStack.length > 0 && parenStack[parenStack.length - 1] === 'scalar-from'

      if (!insideScalarFrom && isUnquotedKeyword(tok, 'FROM')) {
        const cursor = validateTableFactor(idx + 1, endIdx, inheritedCtes, depth)
        assertValidAfterTableFactor(cursor, endIdx, 'FROM')
        prevTok = tokens[cursor - 1]
        idx = cursor
        continue
      }

      if (!insideScalarFrom && isUnquotedKeyword(tok, 'JOIN')) {
        totalJoins += 1
        if (totalJoins > MAX_MOSAIC_JOINS) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_JOIN_LIMIT_EXCEEDED',
            `Query exceeds maximum allowed JOIN count (${MAX_MOSAIC_JOINS}) in Mosaic sandbox.`,
          )
        }
        const cursor = validateTableFactor(idx + 1, endIdx, inheritedCtes, depth)
        assertValidAfterTableFactor(cursor, endIdx, 'JOIN')
        prevTok = tokens[cursor - 1]
        idx = cursor
        continue
      }

      // Recursively validate set operations (UNION / INTERSECT / EXCEPT)
      if (
        parenStack.length === 0
        && (isUnquotedKeyword(tok, 'UNION')
          || isUnquotedKeyword(tok, 'INTERSECT')
          || isUnquotedKeyword(tok, 'EXCEPT'))
      ) {
        let nextIdx = idx + 1
        if (nextIdx < endIdx && (isUnquotedKeyword(tokens[nextIdx], 'ALL') || isUnquotedKeyword(tokens[nextIdx], 'DISTINCT'))) {
          nextIdx += 1
        }
        if (nextIdx < endIdx && isUnquotedKeyword(tokens[nextIdx], 'BY')) {
          nextIdx += 1
          if (nextIdx < endIdx && isUnquotedKeyword(tokens[nextIdx], 'NAME')) {
            nextIdx += 1
          }
        }
        const afterSetOp = nextIdx < endIdx ? tokens[nextIdx] : undefined
        if (
          !isUnquotedKeyword(afterSetOp, 'SELECT')
          && !isUnquotedKeyword(afterSetOp, 'WITH')
          && !isPunct(afterSetOp, '(')
        ) {
          throw new MosaicSqlGuardError(
            'MOSAIC_SQL_NOT_SELECT',
            'Set operations (UNION/INTERSECT/EXCEPT) must be followed by SELECT, WITH, or a parenthesized SELECT.',
          )
        }
        validateQueryRange(nextIdx, endIdx, new Set(inheritedCtes), depth + 1)
        return
      }

      prevTok = tok
      idx += 1
    }
  }

  validateQueryRange(0, tokens.length, new Set<string>(), 0)

  return {
    safeSql,
    declaredCtes: [...allDeclaredCtes],
  }
}
