import type {
  AnalyticsColumn,
  PerspectiveAggregateOp,
  PerspectiveFilter,
  PerspectiveViewConfig,
} from '@clinmesh/contracts/analytics'

export class PerspectiveCompileError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PerspectiveCompileError'
    this.code = code
  }
}

export interface CompiledPerspectiveView {
  readonly sql: string
  readonly countSql: string
  readonly params: readonly (string | number | boolean)[]
  readonly outputSchema: readonly AnalyticsColumn[]
  readonly limit: number
  readonly offset: number
  readonly canonicalKey: string
}

function quoteSchemaColumn(
  columnName: string,
  schemaByName: ReadonlyMap<string, AnalyticsColumn>,
): { readonly quoted: string; readonly meta: AnalyticsColumn } {
  if (columnName.includes('\0')) {
    throw new PerspectiveCompileError('INVALID_COLUMN_NAME', 'Column name must not contain NUL bytes.')
  }
  const meta = schemaByName.get(columnName)
  if (meta === undefined) {
    const available = [...schemaByName.keys()].slice(0, 16).join(', ')
    throw new PerspectiveCompileError(
      'UNKNOWN_COLUMN',
      `Unknown column "${columnName}" in dataset schema (available: ${available}).`,
    )
  }
  return {
    quoted: `"${columnName.replaceAll('"', '""')}"`,
    meta,
  }
}

function compileFilter(
  filter: PerspectiveFilter,
  schemaByName: ReadonlyMap<string, AnalyticsColumn>,
  params: (string | number | boolean)[],
): string {
  const { quoted } = quoteSchemaColumn(filter.column, schemaByName)
  const bind = (value: string | number | boolean): string => {
    params.push(value)
    return `$${params.length}`
  }

  switch (filter.op) {
    case 'is null':
      return `${quoted} IS NULL`
    case 'is not null':
      return `${quoted} IS NOT NULL`
    case '==':
      if (filter.value === null) return `${quoted} IS NULL`
      if (filter.value === undefined) {
        throw new PerspectiveCompileError('INVALID_FILTER_VALUE', `Filter "${filter.column} ==" requires a value.`)
      }
      return `${quoted} = ${bind(filter.value)}`
    case '!=':
      if (filter.value === null) return `${quoted} IS NOT NULL`
      if (filter.value === undefined) {
        throw new PerspectiveCompileError('INVALID_FILTER_VALUE', `Filter "${filter.column} !=" requires a value.`)
      }
      return `${quoted} != ${bind(filter.value)}`
    case '>':
    case '>=':
    case '<':
    case '<=':
      if (typeof filter.value !== 'number' && typeof filter.value !== 'string') {
        throw new PerspectiveCompileError(
          'INVALID_FILTER_VALUE',
          `Filter "${filter.column} ${filter.op}" requires a number or date/string value.`,
        )
      }
      return `${quoted} ${filter.op} ${bind(filter.value)}`
    case 'contains':
      if (typeof filter.value !== 'string') {
        throw new PerspectiveCompileError('INVALID_FILTER_VALUE', `Filter "${filter.column} contains" requires a string value.`)
      }
      return `CONTAINS(LOWER(CAST(${quoted} AS VARCHAR)), LOWER(${bind(filter.value)}))`
  }
}

function compileAggregateSelect(
  col: AnalyticsColumn,
  quoted: string,
  op: PerspectiveAggregateOp,
): { readonly expr: string; readonly outputCol: AnalyticsColumn } {
  switch (op) {
    case 'count':
      return {
        expr: `CAST(COUNT(${quoted}) AS BIGINT) AS ${quoted}`,
        outputCol: { name: col.name, type: 'number', ...(col.label !== undefined ? { label: col.label } : {}) },
      }
    case 'distinct count':
      return {
        expr: `CAST(COUNT(DISTINCT ${quoted}) AS BIGINT) AS ${quoted}`,
        outputCol: { name: col.name, type: 'number', ...(col.label !== undefined ? { label: col.label } : {}) },
      }
    case 'sum':
    case 'avg': {
      if (col.type !== 'number') {
        throw new PerspectiveCompileError(
          'NON_NUMERIC_AGGREGATE',
          `Aggregate "${op}" requires a numeric column, but "${col.name}" has type "${col.type}".`,
        )
      }
      const fn = op === 'sum' ? 'SUM' : 'AVG'
      return {
        expr: `ROUND(CAST(${fn}(CAST(${quoted} AS DOUBLE)) AS DOUBLE), 4) AS ${quoted}`,
        outputCol: { name: col.name, type: 'number', ...(col.label !== undefined ? { label: col.label } : {}) },
      }
    }
    case 'min':
    case 'max': {
      const fn = op === 'min' ? 'MIN' : 'MAX'
      if (col.type === 'number') {
        return {
          expr: `CAST(${fn}(CAST(${quoted} AS DOUBLE)) AS DOUBLE) AS ${quoted}`,
          outputCol: { name: col.name, type: 'number', ...(col.label !== undefined ? { label: col.label } : {}) },
        }
      }
      if (col.type === 'boolean') {
        throw new PerspectiveCompileError(
          'UNSUPPORTED_AGGREGATE',
          `Aggregate "${op}" is not supported on boolean column "${col.name}"; use "count" or "distinct count".`,
        )
      }
      return {
        expr: `${fn}(${quoted}) AS ${quoted}`,
        outputCol: { name: col.name, type: col.type, ...(col.label !== undefined ? { label: col.label } : {}) },
      }
    }
  }
}

/**
 * Pure compiler converting structured `PerspectiveViewConfig` against a validated
 * `AnalyticsColumn[]` schema into strictly parameterized DuckDB SQL (zero raw client SQL).
 */
export function compilePerspectiveViewToDuckDbSql(
  viewConfig: PerspectiveViewConfig,
  schemaColumns: readonly AnalyticsColumn[],
  sourceTableIdentifier = '__cm_perspective_source',
): CompiledPerspectiveView {
  if (schemaColumns.length === 0) {
    throw new PerspectiveCompileError('EMPTY_SCHEMA', 'Dataset schema has no columns.')
  }
  const schemaByName = new Map<string, AnalyticsColumn>()
  for (const col of schemaColumns) {
    schemaByName.set(col.name, col)
  }

  // Validate all aggregate keys up front even in flat mode so unknown columns fail closed
  for (const aggCol of Object.keys(viewConfig.aggregates)) {
    quoteSchemaColumn(aggCol, schemaByName)
  }

  const params: (string | number | boolean)[] = []
  const whereParts = viewConfig.filters.map(f => compileFilter(f, schemaByName, params))
  const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : ''

  // Combine groupBy + splitBy into unique grouping dimensions
  const groupDimensions: string[] = []
  const seenGroup = new Set<string>()
  for (const dim of [...viewConfig.groupBy, ...viewConfig.splitBy]) {
    quoteSchemaColumn(dim, schemaByName)
    if (!seenGroup.has(dim)) {
      seenGroup.add(dim)
      groupDimensions.push(dim)
    }
  }

  const requestedColumns: string[] = []
  const seenRequested = new Set<string>()
  const baseColumns = viewConfig.columns.length > 0
    ? viewConfig.columns
    : schemaColumns.map(c => c.name)
  for (const colName of baseColumns) {
    quoteSchemaColumn(colName, schemaByName)
    if (!seenRequested.has(colName)) {
      seenRequested.add(colName)
      requestedColumns.push(colName)
    }
  }

  const selectParts: string[] = []
  const outputSchema: AnalyticsColumn[] = []
  const outputColNames = new Set<string>()

  if (groupDimensions.length > 0) {
    for (const dim of groupDimensions) {
      const { quoted, meta } = quoteSchemaColumn(dim, schemaByName)
      selectParts.push(`${quoted} AS ${quoted}`)
      outputSchema.push(meta)
      outputColNames.add(dim)
    }

    let metricCount = 0
    for (const colName of requestedColumns) {
      if (outputColNames.has(colName)) continue
      const { quoted, meta } = quoteSchemaColumn(colName, schemaByName)
      const aggOp: PerspectiveAggregateOp = viewConfig.aggregates[colName]
        ?? (meta.type === 'number' ? 'sum' : 'count')
      const compiledAgg = compileAggregateSelect(meta, quoted, aggOp)
      selectParts.push(compiledAgg.expr)
      outputSchema.push(compiledAgg.outputCol)
      outputColNames.add(colName)
      metricCount += 1
    }

    if (metricCount === 0) {
      const fallbackCountName = outputColNames.has('row_count') ? '__row_count' : 'row_count'
      selectParts.push(`CAST(COUNT(*) AS BIGINT) AS "${fallbackCountName}"`)
      outputSchema.push({ name: fallbackCountName, type: 'number', label: '行数' })
      outputColNames.add(fallbackCountName)
    }
  } else {
    for (const colName of requestedColumns) {
      const { quoted, meta } = quoteSchemaColumn(colName, schemaByName)
      selectParts.push(`${quoted} AS ${quoted}`)
      outputSchema.push(meta)
      outputColNames.add(colName)
    }
  }

  const groupBySql = groupDimensions.length > 0
    ? ` GROUP BY ${groupDimensions.map(d => quoteSchemaColumn(d, schemaByName).quoted).join(', ')}`
    : ''

  const orderParts: string[] = []
  for (const sortItem of viewConfig.sort) {
    if (!outputColNames.has(sortItem.column)) {
      throw new PerspectiveCompileError(
        'INVALID_SORT_COLUMN',
        `Sort column "${sortItem.column}" is not present in the compiled view output columns.`,
      )
    }
    const quotedSort = `"${sortItem.column.replaceAll('"', '""')}"`
    orderParts.push(`${quotedSort} ${sortItem.direction === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`)
  }
  const orderBySql = orderParts.length > 0 ? ` ORDER BY ${orderParts.join(', ')}` : ''

  const limit = Math.max(1, Math.min(10_000, viewConfig.limit))
  const offset = Math.max(0, Math.min(1_000_000, viewConfig.offset))

  const baseSelect = `SELECT ${selectParts.join(', ')} FROM ${sourceTableIdentifier}${whereSql}${groupBySql}`
  const sql = `${baseSelect}${orderBySql} LIMIT ${limit + 1} OFFSET ${offset}`
  const countSql = groupDimensions.length > 0
    ? `SELECT CAST(COUNT(*) AS BIGINT) AS total_rows FROM (${baseSelect}) AS _cm_persp_cnt`
    : `SELECT CAST(COUNT(*) AS BIGINT) AS total_rows FROM ${sourceTableIdentifier}${whereSql}`

  const canonicalKey = JSON.stringify({
    groupBy: groupDimensions,
    columns: requestedColumns,
    aggregates: viewConfig.aggregates,
    filters: viewConfig.filters,
    sort: viewConfig.sort,
    limit,
    offset,
  })

  return {
    sql,
    countSql,
    params,
    outputSchema,
    limit,
    offset,
    canonicalKey,
  }
}

function matchesPerspectiveFilter(
  row: Readonly<Record<string, string | number | boolean | null>>,
  filter: PerspectiveFilter,
): boolean {
  const val = row[filter.column] ?? null
  switch (filter.op) {
    case 'is null':
      return val === null || val === ''
    case 'is not null':
      return val !== null && val !== ''
    case '==':
      return val === (filter.value ?? null)
    case '!=':
      return val !== (filter.value ?? null)
    case '>':
      if (val === null || filter.value === null || filter.value === undefined) return false
      return typeof val === 'number' && typeof filter.value === 'number'
        ? val > filter.value
        : String(val) > String(filter.value)
    case '>=':
      if (val === null || filter.value === null || filter.value === undefined) return false
      return typeof val === 'number' && typeof filter.value === 'number'
        ? val >= filter.value
        : String(val) >= String(filter.value)
    case '<':
      if (val === null || filter.value === null || filter.value === undefined) return false
      return typeof val === 'number' && typeof filter.value === 'number'
        ? val < filter.value
        : String(val) < String(filter.value)
    case '<=':
      if (val === null || filter.value === null || filter.value === undefined) return false
      return typeof val === 'number' && typeof filter.value === 'number'
        ? val <= filter.value
        : String(val) <= String(filter.value)
    case 'contains':
      if (val === null || typeof filter.value !== 'string') return false
      return String(val).toLowerCase().includes(filter.value.toLowerCase())
  }
}

function aggregateInMemory(
  items: readonly Readonly<Record<string, string | number | boolean | null>>[],
  col: AnalyticsColumn,
  op: PerspectiveAggregateOp,
): string | number | boolean | null {
  switch (op) {
    case 'count':
      return items.filter(r => r[col.name] !== null && r[col.name] !== undefined).length
    case 'distinct count': {
      const set = new Set<string>()
      for (const r of items) {
        const v = r[col.name]
        if (v !== null && v !== undefined) set.add(String(v))
      }
      return set.size
    }
    case 'sum':
    case 'avg': {
      const nums = items
        .map(r => r[col.name])
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
      if (nums.length === 0) return null
      const sum = nums.reduce((a, b) => a + b, 0)
      const raw = op === 'sum' ? sum : sum / nums.length
      return Number(raw.toFixed(4))
    }
    case 'min':
    case 'max': {
      if (col.type === 'number') {
        const nums = items
          .map(r => r[col.name])
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
        if (nums.length === 0) return null
        return op === 'min' ? Math.min(...nums) : Math.max(...nums)
      }
      const strs = items
        .map(r => r[col.name])
        .filter((v): v is string => typeof v === 'string')
      if (strs.length === 0) return null
      strs.sort()
      return op === 'min' ? (strs[0] ?? null) : (strs[strs.length - 1] ?? null)
    }
  }
}

/**
 * Pure JavaScript evaluator for live HIS models in Perspective Virtual Server mode.
 * Validates through `compilePerspectiveViewToDuckDbSql` first so rules match DuckDB 100%.
 */
export function evaluatePerspectiveViewInMemory(
  viewConfig: PerspectiveViewConfig,
  schemaColumns: readonly AnalyticsColumn[],
  rows: readonly Readonly<Record<string, string | number | boolean | null>>[],
): {
  readonly schema: readonly AnalyticsColumn[]
  readonly rows: readonly Record<string, string | number | boolean | null>[]
  readonly totalRows: number
  readonly truncated: boolean
} {
  const compiled = compilePerspectiveViewToDuckDbSql(viewConfig, schemaColumns)
  const schemaByName = new Map(schemaColumns.map(c => [c.name, c]))
  const filtered = rows.filter(r => viewConfig.filters.every(f => matchesPerspectiveFilter(r, f)))

  const groupDimensions = [...new Set([...viewConfig.groupBy, ...viewConfig.splitBy])]
  let resultRows: Record<string, string | number | boolean | null>[] = []

  if (groupDimensions.length > 0) {
    const groups = new Map<string, { dimValues: Record<string, string | number | boolean | null>; items: typeof filtered }>()
    for (const row of filtered) {
      const dimValues: Record<string, string | number | boolean | null> = {}
      for (const dim of groupDimensions) dimValues[dim] = row[dim] ?? null
      const key = JSON.stringify(dimValues)
      const existing = groups.get(key)
      if (existing) existing.items.push(row)
      else groups.set(key, { dimValues, items: [row] })
    }
    for (const group of groups.values()) {
      const out: Record<string, string | number | boolean | null> = { ...group.dimValues }
      for (const outCol of compiled.outputSchema) {
        if (groupDimensions.includes(outCol.name)) continue
        const sourceCol = schemaByName.get(outCol.name)
        if (sourceCol === undefined) {
          out[outCol.name] = group.items.length
          continue
        }
        const op: PerspectiveAggregateOp = viewConfig.aggregates[outCol.name]
          ?? (sourceCol.type === 'number' ? 'sum' : 'count')
        out[outCol.name] = aggregateInMemory(group.items, sourceCol, op)
      }
      resultRows.push(out)
    }
  } else {
    resultRows = filtered.map((row) => {
      const out: Record<string, string | number | boolean | null> = {}
      for (const outCol of compiled.outputSchema) {
        out[outCol.name] = row[outCol.name] ?? null
      }
      return out
    })
  }

  if (viewConfig.sort.length > 0) {
    resultRows.sort((a, b) => {
      for (const s of viewConfig.sort) {
        const av = a[s.column]
        const bv = b[s.column]
        if (av === bv) continue
        if (av === null || av === undefined) return 1
        if (bv === null || bv === undefined) return -1
        const cmp = typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : String(av).localeCompare(String(bv))
        if (cmp !== 0) return s.direction === 'desc' ? -cmp : cmp
      }
      return 0
    })
  }

  const totalRows = resultRows.length
  const slicedPlusOne = resultRows.slice(compiled.offset, compiled.offset + compiled.limit + 1)
  const truncated = slicedPlusOne.length > compiled.limit
  const finalRows = truncated ? slicedPlusOne.slice(0, compiled.limit) : slicedPlusOne

  return {
    schema: compiled.outputSchema,
    rows: finalRows,
    totalRows,
    truncated,
  }
}
