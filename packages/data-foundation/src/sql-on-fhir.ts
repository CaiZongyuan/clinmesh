import { z } from 'zod'
import {
  lakehouseColumnNameSchema,
  lakehouseTableNameSchema,
  type LakehouseColumnDef,
  type LakehouseColumnType,
} from './lakehouse/index.ts'

export const viewDefinitionConstantSchema = z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/),
  valueString: z.string().optional(),
  valueCode: z.string().optional(),
  valueInteger: z.number().int().optional(),
  valueDecimal: z.number().finite().optional(),
  valueBoolean: z.boolean().optional(),
  valueDate: z.string().optional(),
  valueDateTime: z.string().optional(),
}).strict().superRefine((constant, ctx) => {
  const valueKeys = [
    'valueString',
    'valueCode',
    'valueInteger',
    'valueDecimal',
    'valueBoolean',
    'valueDate',
    'valueDateTime',
  ] as const
  const definedCount = valueKeys.filter(key => constant[key] !== undefined).length
  if (definedCount !== 1) {
    ctx.addIssue({
      code: 'custom',
      message: `ViewDefinition constant "${constant.name}" must specify exactly one value[x] field`,
    })
  }
})

export const viewDefinitionColumnTypeSchema = z.enum([
  'string',
  'code',
  'id',
  'uri',
  'canonical',
  'date',
  'dateTime',
  'integer',
  'decimal',
  'number',
  'boolean',
])

export const viewDefinitionColumnSchema = z.object({
  name: lakehouseColumnNameSchema,
  path: z.string().trim().min(1).max(1_000),
  description: z.string().max(2_000).optional(),
  collection: z.boolean().optional(),
  type: viewDefinitionColumnTypeSchema.optional(),
}).strict()

export interface ViewDefinitionSelect {
  readonly column?: readonly z.infer<typeof viewDefinitionColumnSchema>[] | undefined
  readonly select?: readonly ViewDefinitionSelect[] | undefined
  readonly forEach?: string | undefined
  readonly forEachOrNull?: string | undefined
  readonly unionAll?: readonly ViewDefinitionSelect[] | undefined
}

export const viewDefinitionSelectSchema: z.ZodType<ViewDefinitionSelect> = z.lazy(() =>
  z.object({
    column: z.array(viewDefinitionColumnSchema).optional(),
    select: z.array(viewDefinitionSelectSchema).optional(),
    forEach: z.string().trim().min(1).max(1_000).optional(),
    forEachOrNull: z.string().trim().min(1).max(1_000).optional(),
    unionAll: z.array(viewDefinitionSelectSchema).optional(),
  }).strict().superRefine((sel, ctx) => {
    if (sel.forEach !== undefined && sel.forEachOrNull !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['forEachOrNull'],
        message: 'A ViewDefinition select clause cannot declare both forEach and forEachOrNull',
      })
    }
  }),
)

export const viewDefinitionWhereSchema = z.object({
  path: z.string().trim().min(1).max(1_000),
  description: z.string().max(2_000).optional(),
}).strict()

export const sqlOnFhirViewDefinitionSchema = z.object({
  resourceType: z.literal('ViewDefinition'),
  id: z.string().min(1).max(256).optional(),
  url: z.string().url().optional(),
  version: z.string().min(1).max(128).optional(),
  name: lakehouseTableNameSchema,
  title: z.string().min(1).max(512).optional(),
  status: z.enum(['draft', 'active', 'retired', 'unknown']),
  description: z.string().max(4_000).optional(),
  resource: z.string().regex(/^[A-Z][A-Za-z0-9]+$/, 'Expected FHIR resourceType name'),
  fhirVersion: z.array(z.string().min(1).max(32)).optional(),
  constant: z.array(viewDefinitionConstantSchema).optional(),
  select: z.array(viewDefinitionSelectSchema).min(1),
  where: z.array(viewDefinitionWhereSchema).optional(),
}).strict()

export type ViewDefinitionConstant = z.infer<typeof viewDefinitionConstantSchema>
export type ViewDefinitionColumn = z.infer<typeof viewDefinitionColumnSchema>
export type ViewDefinitionWhere = z.infer<typeof viewDefinitionWhereSchema>
export type SqlOnFhirViewDefinition = z.infer<typeof sqlOnFhirViewDefinitionSchema>

export interface ViewDefinitionEvaluationResult {
  readonly viewName: string
  readonly resourceType: string
  readonly columns: readonly LakehouseColumnDef[]
  readonly rows: readonly Readonly<Record<string, unknown>>[]
}

export interface FhirResourceLike {
  readonly resourceType: string
  readonly id?: string | undefined
  readonly [key: string]: unknown
}

export interface FhirBundleEntryLike {
  readonly fullUrl?: string | undefined
  readonly resource?: FhirResourceLike | undefined
}

export interface FhirBundleLike {
  readonly resourceType: 'Bundle'
  readonly type?: string | undefined
  readonly entry?: readonly FhirBundleEntryLike[] | undefined
}

interface EvalContext {
  readonly rootResource: FhirResourceLike
  readonly rootFullUrl?: string | undefined
  readonly constants: ReadonlyMap<string, unknown>
  readonly referenceIndex: ReadonlyMap<string, { readonly id: string; readonly resourceType: string }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractConstantValue(constant: ViewDefinitionConstant): unknown {
  if (constant.valueString !== undefined) return constant.valueString
  if (constant.valueCode !== undefined) return constant.valueCode
  if (constant.valueInteger !== undefined) return constant.valueInteger
  if (constant.valueDecimal !== undefined) return constant.valueDecimal
  if (constant.valueBoolean !== undefined) return constant.valueBoolean
  if (constant.valueDate !== undefined) return constant.valueDate
  return constant.valueDateTime
}

function mapViewColumnTypeToLakehouse(
  column: ViewDefinitionColumn,
): LakehouseColumnType {
  if (column.collection === true) return 'JSON'
  switch (column.type) {
    case 'integer':
      return 'BIGINT'
    case 'decimal':
    case 'number':
      return 'DOUBLE'
    case 'boolean':
      return 'BOOLEAN'
    case 'string':
    case 'code':
    case 'id':
    case 'uri':
    case 'canonical':
    case 'date':
    case 'dateTime':
    case undefined:
      return 'VARCHAR'
  }
}

function collectViewColumns(selects: readonly ViewDefinitionSelect[]): ViewDefinitionColumn[] {
  const ordered: ViewDefinitionColumn[] = []
  const seen = new Set<string>()
  const pushCol = (col: ViewDefinitionColumn): void => {
    if (!seen.has(col.name)) {
      seen.add(col.name)
      ordered.push(col)
    }
  }
  const visit = (sel: ViewDefinitionSelect): void => {
    for (const col of sel.column ?? []) pushCol(col)
    for (const child of sel.select ?? []) visit(child)
    for (const branch of sel.unionAll ?? []) visit(branch)
  }
  for (const sel of selects) visit(sel)
  return ordered
}

export function inferLakehouseColumnsFromViewDefinition(
  viewDefInput: SqlOnFhirViewDefinition,
): LakehouseColumnDef[] {
  const viewDef = sqlOnFhirViewDefinitionSchema.parse(viewDefInput)
  return collectViewColumns(viewDef.select).map(col => ({
    name: col.name,
    type: mapViewColumnTypeToLakehouse(col),
    nullable: true,
  }))
}

// ── Deterministic FHIRPath Subset Evaluator ───────────────────────────────────

function splitTopLevel(expr: string, delimiter: string): string[] {
  const parts: string[] = []
  let depth = 0
  let bracketDepth = 0
  let inSingleQuote = false
  let start = 0

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (inSingleQuote) {
      if (ch === '\\' && i + 1 < expr.length) {
        i += 1
      } else if (ch === '\'') {
        inSingleQuote = false
      }
      continue
    }
    if (ch === '\'') {
      inSingleQuote = true
      continue
    }
    if (ch === '(') {
      depth += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      continue
    }
    if (ch === ']') {
      bracketDepth -= 1
      continue
    }
    if (depth === 0 && bracketDepth === 0 && expr.startsWith(delimiter, i)) {
      // For word operators like ' and ' / ' or ', ensure delimiter boundaries
      if (/^[a-z]+$/i.test(delimiter)) {
        const before = i > 0 ? expr[i - 1]! : ' '
        const after = i + delimiter.length < expr.length ? expr[i + delimiter.length]! : ' '
        if (!/\s/.test(before) || !/\s/.test(after)) continue
      }
      parts.push(expr.slice(start, i).trim())
      start = i + delimiter.length
      i += delimiter.length - 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts
}

function isWrappedInOuterParens(expr: string): boolean {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return false
  let depth = 0
  let inSingleQuote = false
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (inSingleQuote) {
      if (ch === '\\' && i + 1 < expr.length) i += 1
      else if (ch === '\'') inSingleQuote = false
      continue
    }
    if (ch === '\'') {
      inSingleQuote = true
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0 && i < expr.length - 1) return false
    }
  }
  return depth === 0
}

function unescapeFhirPathString(literal: string): string {
  const inner = literal.slice(1, -1)
  return inner.replace(/\\(['"\\])/g, '$1')
}

function splitPathSegments(expr: string): string[] {
  const segments: string[] = []
  let depth = 0
  let bracketDepth = 0
  let inSingleQuote = false
  let start = 0

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (inSingleQuote) {
      if (ch === '\\' && i + 1 < expr.length) i += 1
      else if (ch === '\'') inSingleQuote = false
      continue
    }
    if (ch === '\'') {
      inSingleQuote = true
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    else if (ch === '.' && depth === 0 && bracketDepth === 0) {
      // Do not split decimal numeric literals like 12.5
      const left = expr.slice(start, i)
      const rightChar = expr[i + 1]
      if (/^-?\d+$/.test(left.trim()) && rightChar !== undefined && /\d/.test(rightChar)) {
        continue
      }
      segments.push(expr.slice(start, i).trim())
      start = i + 1
    }
  }
  segments.push(expr.slice(start).trim())
  return segments.filter(seg => seg.length > 0)
}

function isTruthyCollection(values: readonly unknown[]): boolean {
  if (values.length === 0) return false
  if (values.length === 1 && typeof values[0] === 'boolean') return values[0]
  return values.some(item => item !== false && item !== null && item !== undefined)
}

function resolveReferenceKey(
  item: unknown,
  expectedType: string | undefined,
  ctx: EvalContext,
): string | undefined {
  let rawRef: string | undefined
  if (typeof item === 'string') {
    rawRef = item
  } else if (isRecord(item) && typeof item.reference === 'string') {
    rawRef = item.reference
  }
  if (rawRef === undefined || rawRef.trim().length === 0) return undefined
  const ref = rawRef.trim()

  const indexed = ctx.referenceIndex.get(ref)
  if (indexed !== undefined) {
    if (expectedType !== undefined && indexed.resourceType !== expectedType) {
      return undefined
    }
    return indexed.id
  }

  if (ref.startsWith('urn:uuid:')) {
    return ref.slice('urn:uuid:'.length)
  }

  const slashIdx = ref.lastIndexOf('/')
  if (slashIdx > 0) {
    const prefix = ref.slice(0, slashIdx)
    const id = ref.slice(slashIdx + 1)
    const resourceType = prefix.includes('/') ? prefix.slice(prefix.lastIndexOf('/') + 1) : prefix
    if (expectedType !== undefined && resourceType !== expectedType) {
      return undefined
    }
    return id.length > 0 ? id : undefined
  }

  return ref
}

function resolveResourceKey(item: unknown, ctx: EvalContext): string | undefined {
  if (isRecord(item)) {
    if (typeof item.id === 'string' && item.id.length > 0) return item.id
    if (item === ctx.rootResource && ctx.rootFullUrl !== undefined) {
      return ctx.rootFullUrl.startsWith('urn:uuid:')
        ? ctx.rootFullUrl.slice('urn:uuid:'.length)
        : ctx.rootFullUrl
    }
  }
  return undefined
}

function findTopLevelComparison(expr: string): {
  readonly left: string
  readonly op: '=' | '!=' | '~'
  readonly right: string
} | undefined {
  let depth = 0
  let bracketDepth = 0
  let inSingleQuote = false

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (inSingleQuote) {
      if (ch === '\\' && i + 1 < expr.length) i += 1
      else if (ch === '\'') inSingleQuote = false
      continue
    }
    if (ch === '\'') {
      inSingleQuote = true
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    else if (depth === 0 && bracketDepth === 0) {
      if (expr.startsWith('!=', i)) {
        return { left: expr.slice(0, i).trim(), op: '!=', right: expr.slice(i + 2).trim() }
      }
      if (ch === '=') {
        return { left: expr.slice(0, i).trim(), op: '=', right: expr.slice(i + 1).trim() }
      }
      if (ch === '~') {
        return { left: expr.slice(0, i).trim(), op: '~', right: expr.slice(i + 1).trim() }
      }
    }
  }
  return undefined
}

function compareCollections(
  left: readonly unknown[],
  op: '=' | '!=' | '~',
  right: readonly unknown[],
): boolean {
  if (left.length === 0 || right.length === 0) {
    return op === '!=' ? left.length !== right.length : false
  }
  const lhs = left[0]
  const rhs = right[0]
  if (op === '~') {
    const equal = String(lhs).trim().toLowerCase() === String(rhs).trim().toLowerCase()
    return equal
  }
  const equal = lhs === rhs
  return op === '=' ? equal : !equal
}

function applyFunctionSegment(
  current: readonly unknown[],
  fnName: string,
  rawArgs: string,
  ctx: EvalContext,
): unknown[] {
  const args = rawArgs.trim().length === 0 ? [] : splitTopLevel(rawArgs, ',')
  switch (fnName) {
    case 'first':
      return current.length > 0 ? [current[0]!] : []
    case 'last':
      return current.length > 0 ? [current[current.length - 1]!] : []
    case 'single':
      if (current.length > 1) {
        throw new Error(`FHIRPATH_SINGLE_ERROR: expected at most 1 item, got ${current.length}`)
      }
      return current.length === 1 ? [current[0]!] : []
    case 'count':
      return [current.length]
    case 'empty':
      return [current.length === 0]
    case 'exists': {
      if (args.length === 0) return [current.length > 0]
      const predicate = args[0]!
      return [current.some(item => isTruthyCollection(evaluateFhirPath(predicate, [item], ctx)))]
    }
    case 'not':
      return [!isTruthyCollection(current)]
    case 'distinct': {
      const seen = new Set<string>()
      const out: unknown[] = []
      for (const item of current) {
        const key = typeof item === 'object' && item !== null ? JSON.stringify(item) : `${typeof item}:${String(item)}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push(item)
        }
      }
      return out
    }
    case 'where': {
      if (args.length !== 1) {
        throw new Error('FHIRPATH_WHERE_ERROR: where() requires exactly 1 predicate argument')
      }
      const predicate = args[0]!
      return current.filter(item => isTruthyCollection(evaluateFhirPath(predicate, [item], ctx)))
    }
    case 'ofType':
    case 'as': {
      if (args.length !== 1) return []
      const targetType = args[0]!.trim().replace(/^['"]|['"]$/g, '')
      const targetCapitalized = targetType.slice(0, 1).toUpperCase() + targetType.slice(1)
      const results: unknown[] = []
      for (const item of current) {
        if (isRecord(item) && item.__choiceContainer === true && isRecord(item.__parent)) {
          const propName = `${String(item.__prefix)}${targetCapitalized}`
          const candidate = item.__parent[propName]
          if (candidate !== undefined && candidate !== null) {
            if (Array.isArray(candidate)) results.push(...candidate)
            else results.push(candidate)
          }
          continue
        }
        if (isRecord(item) && item.resourceType === targetType) {
          results.push(item)
          continue
        }
        if (targetType === 'string' && typeof item === 'string') results.push(item)
        else if ((targetType === 'integer' || targetType === 'decimal') && typeof item === 'number') results.push(item)
        else if (targetType === 'boolean' && typeof item === 'boolean') results.push(item)
      }
      return results
    }
    case 'getResourceKey': {
      const keys: string[] = []
      for (const item of current) {
        const key = resolveResourceKey(item, ctx)
        if (key !== undefined) keys.push(key)
      }
      return keys
    }
    case 'getReferenceKey': {
      const expectedType = args[0] !== undefined
        ? args[0]!.trim().replace(/^['"]|['"]$/g, '')
        : undefined
      const keys: string[] = []
      for (const item of current) {
        const key = resolveReferenceKey(item, expectedType, ctx)
        if (key !== undefined) keys.push(key)
      }
      return keys
    }
    case 'coalesce': {
      for (const arg of args) {
        const evaluated = evaluateFhirPath(arg, current, ctx)
        if (evaluated.length > 0) return evaluated
      }
      return []
    }
    case 'join': {
      const sep = args[0] !== undefined ? String(evaluateFhirPath(args[0]!, current, ctx)[0] ?? '') : ''
      if (current.length === 0) return []
      return [current.map(item => String(item)).join(sep)]
    }
    case 'toString':
      return current.map(item => String(item))
    default:
      throw new Error(`FHIRPATH_UNSUPPORTED_FUNCTION: unsupported FHIRPath function "${fnName}()"`)
  }
}

function applyPropertySegment(current: readonly unknown[], segment: string, ctx: EvalContext): unknown[] {
  // Handle indexers like `name[0]`
  const indexMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\[(\d+)\]$/.exec(segment)
  if (indexMatch !== null) {
    const prop = indexMatch[1]!
    const idx = Number.parseInt(indexMatch[2]!, 10)
    const values = applyPropertySegment(current, prop, ctx)
    return idx >= 0 && idx < values.length ? [values[idx]!] : []
  }

  // Handle function call like `where(...)` or `first()`
  const parenIdx = segment.indexOf('(')
  if (parenIdx > 0 && segment.endsWith(')')) {
    const fnName = segment.slice(0, parenIdx).trim()
    const rawArgs = segment.slice(parenIdx + 1, -1)
    return applyFunctionSegment(current, fnName, rawArgs, ctx)
  }

  // Handle plain property traversal
  const next: unknown[] = []
  for (const item of current) {
    if (!isRecord(item)) continue
    if (Object.prototype.hasOwnProperty.call(item, segment)) {
      const val = item[segment]
      if (val === undefined || val === null) continue
      if (Array.isArray(val)) {
        for (const el of val) {
          if (el !== undefined && el !== null) next.push(el)
        }
      } else {
        next.push(val)
      }
      continue
    }
    // Support FHIR choice-type prefix like `value` -> `valueQuantity` / `valueString` for `.ofType(...)`
    const hasChoiceMatch = Object.keys(item).some(
      key => key.startsWith(segment) && key.length > segment.length && /^[A-Z]/.test(key[segment.length]!),
    )
    if (hasChoiceMatch) {
      next.push({ __choiceContainer: true, __parent: item, __prefix: segment })
    }
  }
  return next
}

export function evaluateFhirPath(
  rawExpression: string,
  inputCollection: readonly unknown[],
  ctx: EvalContext,
): unknown[] {
  const expr = rawExpression.trim()
  if (expr.length === 0) return []

  // Strip redundant outer parentheses
  if (isWrappedInOuterParens(expr)) {
    return evaluateFhirPath(expr.slice(1, -1), inputCollection, ctx)
  }

  // Boolean OR
  const orParts = splitTopLevel(expr, 'or')
  if (orParts.length > 1) {
    return [orParts.some(part => isTruthyCollection(evaluateFhirPath(part, inputCollection, ctx)))]
  }

  // Boolean AND
  const andParts = splitTopLevel(expr, 'and')
  if (andParts.length > 1) {
    return [andParts.every(part => isTruthyCollection(evaluateFhirPath(part, inputCollection, ctx)))]
  }

  // Union operator `|`
  const unionParts = splitTopLevel(expr, '|')
  if (unionParts.length > 1) {
    const combined: unknown[] = []
    for (const part of unionParts) {
      combined.push(...evaluateFhirPath(part, inputCollection, ctx))
    }
    return combined
  }

  // Comparison operators `=`, `!=`, `~`
  const comparison = findTopLevelComparison(expr)
  if (comparison !== undefined) {
    const leftVal = evaluateFhirPath(comparison.left, inputCollection, ctx)
    const rightVal = evaluateFhirPath(comparison.right, inputCollection, ctx)
    return [compareCollections(leftVal, comparison.op, rightVal)]
  }

  // Single-quoted string literal
  if (expr.startsWith('\'') && expr.endsWith('\'') && expr.length >= 2) {
    return [unescapeFhirPathString(expr)]
  }

  // Boolean literals
  if (expr === 'true') return [true]
  if (expr === 'false') return [false]

  // Numeric literal
  if (/^-?\d+(?:\.\d+)?$/.test(expr)) {
    return [Number(expr)]
  }

  // Constant reference `%name`
  if (expr.startsWith('%') && /^%[a-zA-Z_][a-zA-Z0-9_-]*$/.test(expr)) {
    const name = expr.slice(1)
    if (!ctx.constants.has(name)) {
      throw new Error(`FHIRPATH_UNKNOWN_CONSTANT: constant "%${name}" is not declared in ViewDefinition`)
    }
    const val = ctx.constants.get(name)
    return val === undefined || val === null ? [] : [val]
  }

  // Dot-separated path segments
  const segments = splitPathSegments(expr)
  let current: unknown[] = [...inputCollection]

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (i === 0 && seg === '$this') {
      continue
    }
    if (i === 0 && isWrappedInOuterParens(seg)) {
      current = evaluateFhirPath(seg.slice(1, -1), current, ctx)
      continue
    }
    if (i === 0 && seg.startsWith('%')) {
      current = evaluateFhirPath(seg, current, ctx)
      continue
    }
    current = applyPropertySegment(current, seg, ctx)
    if (current.length === 0) {
      // Functions like count(), empty(), exists(), not(), coalesce() can still operate on empty collections
      const nextSeg = segments[i + 1]
      if (nextSeg === undefined || !/^(?:count|empty|exists|not|coalesce)\(/.test(nextSeg)) {
        // Continue loop only if remaining segments might handle empty collection
        const hasEmptyAwareTail = segments
          .slice(i + 1)
          .some(tail => /^(?:count|empty|exists|not|coalesce)\(/.test(tail))
        if (!hasEmptyAwareTail) break
      }
    }
  }

  return current
}

function coerceColumnValue(values: readonly unknown[], column: ViewDefinitionColumn): unknown {
  if (column.collection === true) {
    return values.map(v => coerceScalar(v, column.type))
  }
  if (values.length === 0) return null
  return coerceScalar(values[0], column.type)
}

function coerceScalar(value: unknown, type: ViewDefinitionColumn['type']): unknown {
  if (value === null || value === undefined) return null
  switch (type) {
    case 'integer': {
      if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
      if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
      return null
    }
    case 'decimal':
    case 'number': {
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value))) {
        return Number(value)
      }
      return null
    }
    case 'boolean':
      if (typeof value === 'boolean') return value
      if (value === 'true') return true
      if (value === 'false') return false
      return Boolean(value)
    case 'string':
    case 'code':
    case 'id':
    case 'uri':
    case 'canonical':
    case 'date':
    case 'dateTime':
      return typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value)
    case undefined:
      return value
  }
}

function crossProductRows(
  leftRows: readonly Record<string, unknown>[],
  rightRows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  if (leftRows.length === 0 || rightRows.length === 0) return []
  const merged: Record<string, unknown>[] = []
  for (const left of leftRows) {
    for (const right of rightRows) {
      merged.push({ ...left, ...right })
    }
  }
  return merged
}

function evaluateSelectClause(
  selectClause: ViewDefinitionSelect,
  focusCollection: readonly unknown[],
  ctx: EvalContext,
): Record<string, unknown>[] {
  let contexts: readonly (readonly unknown[])[] = [focusCollection]

  if (selectClause.forEach !== undefined) {
    const iterated = evaluateFhirPath(selectClause.forEach, focusCollection, ctx)
    if (iterated.length === 0) return []
    contexts = iterated.map(item => [item])
  } else if (selectClause.forEachOrNull !== undefined) {
    const iterated = evaluateFhirPath(selectClause.forEachOrNull, focusCollection, ctx)
    contexts = iterated.length > 0 ? iterated.map(item => [item]) : [[]]
  }

  const allRows: Record<string, unknown>[] = []
  for (const itemContext of contexts) {
    const baseRow: Record<string, unknown> = {}
    for (const col of selectClause.column ?? []) {
      const evaluated = itemContext.length === 0
        ? []
        : evaluateFhirPath(col.path, itemContext, ctx)
      baseRow[col.name] = coerceColumnValue(evaluated, col)
    }

    let currentRows: Record<string, unknown>[] = [baseRow]

    if (selectClause.select !== undefined && selectClause.select.length > 0) {
      for (const childSelect of selectClause.select) {
        const childRows = evaluateSelectClause(childSelect, itemContext, ctx)
        currentRows = crossProductRows(currentRows, childRows)
        if (currentRows.length === 0) break
      }
    }

    if (selectClause.unionAll !== undefined && selectClause.unionAll.length > 0 && currentRows.length > 0) {
      const unionRows: Record<string, unknown>[] = []
      for (const branch of selectClause.unionAll) {
        const branchRows = evaluateSelectClause(branch, itemContext, ctx)
        unionRows.push(...crossProductRows(currentRows, branchRows))
      }
      currentRows = unionRows
    }

    allRows.push(...currentRows)
  }

  return allRows
}

function normalizeInputResources(
  input: FhirBundleLike | readonly FhirResourceLike[],
): {
  readonly items: readonly { readonly fullUrl?: string | undefined; readonly resource: FhirResourceLike }[]
  readonly referenceIndex: ReadonlyMap<string, { readonly id: string; readonly resourceType: string }>
} {
  const items: { readonly fullUrl?: string | undefined; readonly resource: FhirResourceLike }[] = []
  const referenceIndex = new Map<string, { readonly id: string; readonly resourceType: string }>()

  if (Array.isArray(input)) {
    for (const rawResource of input) {
      if (!isRecord(rawResource) || typeof rawResource.resourceType !== 'string') continue
      const resource = rawResource as FhirResourceLike
      items.push({ resource })
      if (typeof resource.id === 'string' && resource.id.length > 0) {
        referenceIndex.set(`${resource.resourceType}/${resource.id}`, {
          id: resource.id,
          resourceType: resource.resourceType,
        })
      }
    }
  } else if (isRecord(input) && input.resourceType === 'Bundle' && Array.isArray(input.entry)) {
    for (const entry of input.entry) {
      if (!isRecord(entry) || !isRecord(entry.resource) || typeof entry.resource.resourceType !== 'string') {
        continue
      }
      const resource = entry.resource as FhirResourceLike
      const fullUrl = typeof entry.fullUrl === 'string' ? entry.fullUrl : undefined
      items.push({ fullUrl, resource })
      const resolvedId = typeof resource.id === 'string' && resource.id.length > 0
        ? resource.id
        : fullUrl?.startsWith('urn:uuid:')
          ? fullUrl.slice('urn:uuid:'.length)
          : undefined
      if (resolvedId !== undefined) {
        referenceIndex.set(`${resource.resourceType}/${resolvedId}`, {
          id: resolvedId,
          resourceType: resource.resourceType,
        })
        if (fullUrl !== undefined) {
          referenceIndex.set(fullUrl, {
            id: resolvedId,
            resourceType: resource.resourceType,
          })
        }
      }
    }
  }

  return { items, referenceIndex }
}

/**
 * Evaluates a declarative SQL on FHIR v2 `ViewDefinition` over a FHIR R4/R5
 * Bundle or array of FHIR resources, returning typed tabular rows and inferred
 * Lakehouse column schemas ready for `ClinicalLakehouseStore.writeSnapshot(...)`.
 */
export function evaluateViewDefinition(
  viewDefInput: SqlOnFhirViewDefinition,
  resourcesOrBundle: FhirBundleLike | readonly FhirResourceLike[],
): ViewDefinitionEvaluationResult {
  const viewDef = sqlOnFhirViewDefinitionSchema.parse(viewDefInput)
  const columns = inferLakehouseColumnsFromViewDefinition(viewDef)
  const constants = new Map<string, unknown>()
  for (const constant of viewDef.constant ?? []) {
    constants.set(constant.name, extractConstantValue(constant))
  }

  const { items, referenceIndex } = normalizeInputResources(resourcesOrBundle)
  const matchingItems = items.filter(item => item.resource.resourceType === viewDef.resource)
  const rows: Record<string, unknown>[] = []

  for (const item of matchingItems) {
    const ctx: EvalContext = {
      rootResource: item.resource,
      rootFullUrl: item.fullUrl,
      constants,
      referenceIndex,
    }

    if (viewDef.where !== undefined && viewDef.where.length > 0) {
      const allPass = viewDef.where.every(clause =>
        isTruthyCollection(evaluateFhirPath(clause.path, [item.resource], ctx)),
      )
      if (!allPass) continue
    }

    let resourceRows: Record<string, unknown>[] = [{}]
    for (const selectClause of viewDef.select) {
      const evaluated = evaluateSelectClause(selectClause, [item.resource], ctx)
      resourceRows = crossProductRows(resourceRows, evaluated)
      if (resourceRows.length === 0) break
    }

    // Ensure every declared column exists with explicit `null` when omitted by union branches
    for (const row of resourceRows) {
      const normalized: Record<string, unknown> = {}
      for (const col of columns) {
        normalized[col.name] = Object.prototype.hasOwnProperty.call(row, col.name)
          ? (row[col.name] ?? null)
          : null
      }
      rows.push(normalized)
    }
  }

  return {
    viewName: viewDef.name,
    resourceType: viewDef.resource,
    columns,
    rows,
  }
}
