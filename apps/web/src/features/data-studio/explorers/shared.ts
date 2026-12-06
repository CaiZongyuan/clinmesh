import type {
  AnalyticsColumn,
  AnalyticsDatasetDescriptor,
  AnalyticsDatasetTarget,
  PerspectiveVirtualResponse,
} from '@clinmesh/contracts/analytics'
import { z } from 'zod'

export type TabularCellValue = string | number | boolean | null
export type TabularRow = Record<string, TabularCellValue>

const performanceMemorySchema = z.object({
  memory: z.object({
    usedJSHeapSize: z.number().nonnegative(),
  }),
})

export function measureJsHeapMb(): number | null {
  if (typeof performance === 'undefined') return null
  const parsed = performanceMemorySchema.safeParse(performance)
  if (!parsed.success) return null
  return Math.round((parsed.data.memory.usedJSHeapSize / (1024 * 1024)) * 100) / 100
}

export function buildDatasetTarget(dataset: AnalyticsDatasetDescriptor): AnalyticsDatasetTarget {
  if (dataset.modelId !== undefined) {
    return { modelId: dataset.modelId }
  }
  return {
    assetId: dataset.assetId ?? dataset.datasetKey,
    ...(dataset.version !== undefined ? { version: dataset.version } : {}),
  }
}

export function columnarToRows(response: PerspectiveVirtualResponse): TabularRow[] {
  const columnNames = response.schema.length > 0
    ? response.schema.map(col => col.name)
    : Object.keys(response.columns)
  const rows: TabularRow[] = []
  for (let rowIdx = 0; rowIdx < response.rowCount; rowIdx += 1) {
    const row: TabularRow = {}
    for (const colName of columnNames) {
      const colValues = response.columns[colName]
      row[colName] = colValues?.[rowIdx] ?? null
    }
    rows.push(row)
  }
  return rows
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const buffer = new ArrayBuffer(binary.length)
  const view = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) {
    view[i] = binary.charCodeAt(i)
  }
  return buffer
}

export function base64ToUint8Array(base64: string): Uint8Array {
  return new Uint8Array(base64ToArrayBuffer(base64))
}

export function pickDefaultFields(columns: readonly AnalyticsColumn[]): {
  readonly xField: string
  readonly yField: string | undefined
  readonly colorField: string | undefined
} {
  const categorical = columns.find(col => col.type === 'string' || col.type === 'date' || col.type === 'boolean')
  const numerics = columns.filter(col => col.type === 'number')
  const xField = categorical?.name ?? columns[0]?.name ?? 'category'
  const yField = numerics.find(col => col.name !== xField)?.name ?? numerics[0]?.name
  const colorField = columns.find(col =>
    col.name !== xField && col.name !== yField && (col.type === 'string' || col.type === 'boolean'),
  )?.name
  return { xField, yField, colorField }
}

const CHART_TOKEN_FALLBACKS: Readonly<Record<string, string>> = {
  '--chart-1': 'oklch(0.55 0.16 196)',
  '--chart-2': 'oklch(0.6 0.14 250)',
  '--chart-3': 'oklch(0.65 0.15 155)',
  '--chart-4': 'oklch(0.68 0.15 70)',
  '--border': 'oklch(0.86 0.01 250)',
  '--foreground': 'oklch(0.2 0.02 250)',
  '--muted-foreground': 'oklch(0.52 0.02 250)',
  '--card': 'oklch(1 0 0)',
}

export function readSemanticCssColor(varName: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return CHART_TOKEN_FALLBACKS[varName] ?? 'oklch(0.55 0.16 196)'
  }
  let current = window.getComputedStyle(document.documentElement).getPropertyValue(varName).trim()
  let guard = 0
  while (current.startsWith('var(') && guard < 4) {
    guard += 1
    const match = current.match(/^var\(\s*(--[A-Za-z0-9_-]+)/)
    if (!match?.[1]) break
    current = window.getComputedStyle(document.documentElement).getPropertyValue(match[1]).trim()
  }
  return current.length > 0 ? current : (CHART_TOKEN_FALLBACKS[varName] ?? 'oklch(0.55 0.16 196)')
}

export function readChartPalette(): readonly [string, string, string, string] {
  return [
    readSemanticCssColor('--chart-1'),
    readSemanticCssColor('--chart-2'),
    readSemanticCssColor('--chart-3'),
    readSemanticCssColor('--chart-4'),
  ]
}

export function quoteSqlIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

export function buildDefaultMosaicSql(columns: readonly AnalyticsColumn[], maxRows = 500): string {
  const { xField, yField } = pickDefaultFields(columns)
  if (columns.length === 0) {
    return `SELECT * FROM dataset LIMIT ${maxRows}`
  }
  if (yField !== undefined && yField !== xField) {
    return [
      `SELECT ${quoteSqlIdentifier(xField)} AS ${quoteSqlIdentifier(xField)},`,
      `  COUNT(*) AS row_count,`,
      `  AVG(${quoteSqlIdentifier(yField)}) AS avg_metric`,
      'FROM dataset',
      `GROUP BY ${quoteSqlIdentifier(xField)}`,
      'ORDER BY row_count DESC',
      `LIMIT ${Math.min(maxRows, 100)}`,
    ].join('\n')
  }
  return `SELECT * FROM dataset LIMIT ${Math.min(maxRows, 200)}`
}

export function formatCellDisplay(value: TabularCellValue | undefined): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—'
    return Number.isInteger(value) ? String(value) : value.toFixed(2)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return value
}
