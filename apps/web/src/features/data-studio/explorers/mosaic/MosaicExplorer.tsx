import type { AnalyticsColumn, MosaicQueryResponse } from '@clinmesh/contracts/analytics'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Textarea } from '@clinmesh/ui/components/textarea'
import {
  Coordinator,
  Selection,
  type ArrowQueryRequest,
  type Connector,
  type ConnectorQueryOptions,
  type ExecQueryRequest,
} from '@uwdata/mosaic-core'
import { createAPIContext } from '@uwdata/vgplot'
import { Table as ArrowTable, Utf8, tableFromJSON, tableToIPC, vectorFromArray } from 'apache-arrow'
import {
  CircleAlertIcon,
  NetworkIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { queryMosaicSandbox } from '../../api.ts'
import type { DataExplorerEngineProps } from '../../types.ts'
import {
  base64ToUint8Array,
  buildDatasetTarget,
  buildDefaultMosaicSql,
  formatCellDisplay,
  measureJsHeapMb,
  pickDefaultFields,
  quoteSqlIdentifier,
  readChartPalette,
  type TabularRow,
} from '../shared.ts'

const MODULE_LOADED_AT = typeof performance !== 'undefined' ? performance.now() : 0

interface SandboxSqlLogEntry {
  readonly sql: string
  readonly rowCount: number
  readonly durationMs: number
  readonly sandboxEnforced: true
  readonly recordedAt: string
}

function mapAnalyticsColumnTypeToDuckDb(type: AnalyticsColumn['type']): string {
  switch (type) {
    case 'number':
      return 'DOUBLE'
    case 'boolean':
      return 'BOOLEAN'
    case 'date':
      return 'DATE'
    case 'string':
      return 'VARCHAR'
  }
}

function buildDescribeArrowIpc(
  rows: readonly {
    readonly column_name: string
    readonly column_type: string
  }[],
): Uint8Array {
  const columnNames = rows.map(r => r.column_name)
  const columnTypes = rows.map(r => r.column_type)
  const nullFlags = rows.map(() => 'YES')
  const emptyNullable: (string | null)[] = rows.map(() => null)
  const table = new ArrowTable({
    column_name: vectorFromArray(columnNames, new Utf8()),
    column_type: vectorFromArray(columnTypes, new Utf8()),
    null: vectorFromArray(nullFlags, new Utf8()),
    key: vectorFromArray(emptyNullable, new Utf8()),
    default: vectorFromArray(emptyNullable, new Utf8()),
    extra: vectorFromArray(emptyNullable, new Utf8()),
  })
  return tableToIPC(table, 'stream')
}

function resolveDescribeSelectType(
  exprRaw: string,
  columns: readonly AnalyticsColumn[],
): { readonly column_name: string; readonly column_type: string } {
  const trimmedExpr = exprRaw.trim()
  const unquoted = trimmedExpr.replace(/^"(.*)"$/, '$1').replaceAll('""', '"')
  const exactCol = columns.find(c => c.name === unquoted)
  if (exactCol !== undefined) {
    return {
      column_name: exactCol.name,
      column_type: mapAnalyticsColumnTypeToDuckDb(exactCol.type),
    }
  }
  if (/^(?:COUNT|SUM|AVG|MEAN|MEDIAN|STDDEV|VAR|QUANTILE|PERCENTILE|FLOOR|CEIL|ROUND)\s*\(/i.test(trimmedExpr)) {
    return { column_name: 'column', column_type: 'DOUBLE' }
  }
  const minMaxMatch = /^(?:MIN|MAX)\s*\(\s*"?([^")]+)"?\s*\)/i.exec(trimmedExpr)
  if (minMaxMatch?.[1]) {
    const innerCol = columns.find(c => c.name === minMaxMatch[1])
    return {
      column_name: innerCol?.name ?? 'column',
      column_type: innerCol ? mapAnalyticsColumnTypeToDuckDb(innerCol.type) : 'DOUBLE',
    }
  }
  const referencedCol = columns.find(c =>
    trimmedExpr.includes(`"${c.name}"`)
    || new RegExp(`\\b${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(trimmedExpr),
  )
  return {
    column_name: referencedCol?.name ?? 'column',
    column_type: referencedCol ? mapAnalyticsColumnTypeToDuckDb(referencedCol.type) : 'DOUBLE',
  }
}

export function tryBuildLocalDescribeArrowIpc(
  sql: string,
  columns: readonly AnalyticsColumn[],
): Uint8Array | null {
  const trimmed = sql.trim()
  if (!/^(?:DESCRIBE|DESC)\b/i.test(trimmed)) {
    return null
  }
  const body = trimmed.replace(/^(?:DESCRIBE|DESC)\s+/i, '').trim()

  // Mosaic getFieldInfo / QueryConsolidator issues `DESC SELECT <expr> AS "<alias>"[, ...] FROM ...`
  if (/^SELECT\b/i.test(body)) {
    const selectListMatch = /^SELECT\s+([\s\S]+?)(?:\s+FROM\b|$)/i.exec(body)
    const selectList = selectListMatch?.[1] ?? ''
    const parsedRows: Array<{ readonly column_name: string; readonly column_type: string }> = []
    for (const part of selectList.split(',')) {
      const trimmedPart = part.trim()
      if (trimmedPart.length === 0) continue
      const aliasMatch = /^([\s\S]+?)\s+AS\s+"?([A-Za-z0-9_$-]+)"?$/i.exec(trimmedPart)
      if (aliasMatch) {
        const resolved = resolveDescribeSelectType(aliasMatch[1] ?? '', columns)
        parsedRows.push({
          column_name: aliasMatch[2] ?? 'column',
          column_type: resolved.column_type,
        })
      } else {
        const resolved = resolveDescribeSelectType(trimmedPart, columns)
        parsedRows.push({
          column_name: trimmedPart.replaceAll('"', '') || 'column',
          column_type: resolved.column_type,
        })
      }
    }
    if (parsedRows.length === 0) {
      parsedRows.push(resolveDescribeSelectType('', columns))
    }
    return buildDescribeArrowIpc(parsedRows)
  }

  // Mosaic getTableInfo issues `DESC "dataset"` / `DESCRIBE dataset`
  const rows = columns.length > 0
    ? columns.map(col => ({
        column_name: col.name,
        column_type: mapAnalyticsColumnTypeToDuckDb(col.type),
      }))
    : [{ column_name: 'column', column_type: 'VARCHAR' }]
  return buildDescribeArrowIpc(rows)
}

/**
 * Custom Mosaic Connector strictly routing EVERY query through ClinMesh's
 * isolated single-snapshot read-only DuckDB sandbox (/api/analytics/v1/mosaic/query).
 * Intercepts local DESCRIBE / DESC metadata queries against known dataset.columns
 * so the server sandbox remains 100% strict SELECT-only with zero HTTP 400 noise.
 * NEVER uses @duckdb/duckdb-wasm or wasmConnector.
 */
export class ClinMeshMosaicSandboxConnector implements Connector {
  private readonly target: ReturnType<typeof buildDatasetTarget>
  private readonly columns: readonly AnalyticsColumn[]
  private readonly onQueryCompleted: (entry: SandboxSqlLogEntry) => void

  constructor(
    target: ReturnType<typeof buildDatasetTarget>,
    columns: readonly AnalyticsColumn[],
    onQueryCompleted: (entry: SandboxSqlLogEntry) => void,
  ) {
    this.target = target
    this.columns = columns
    this.onQueryCompleted = onQueryCompleted
  }

  query(query: ArrowQueryRequest, options?: ConnectorQueryOptions): Promise<Uint8Array>
  query(query: ExecQueryRequest, options?: ConnectorQueryOptions): Promise<void>
  async query(
    query: ArrowQueryRequest | ExecQueryRequest,
    options?: ConnectorQueryOptions,
  ): Promise<Uint8Array | void> {
    if (query.type === 'exec') {
      // Read-only single-snapshot sandbox rejects DDL/DML; treat Mosaic exec hints as no-op.
      return undefined
    }

    const localDescribeBytes = tryBuildLocalDescribeArrowIpc(query.sql, this.columns)
    if (localDescribeBytes !== null) {
      return localDescribeBytes
    }

    const started = typeof performance !== 'undefined' ? performance.now() : 0
    const response = await queryMosaicSandbox(
      {
        target: this.target,
        sql: query.sql,
        format: 'arrow-ipc',
        maxRows: 2_000,
      },
      options?.signal,
    )
    const elapsed = typeof performance !== 'undefined' ? Math.max(0.1, performance.now() - started) : 0.1
    this.onQueryCompleted({
      sql: query.sql,
      rowCount: response.rowCount,
      durationMs: response.durationMs > 0 ? response.durationMs : elapsed,
      sandboxEnforced: response.sandboxEnforced,
      recordedAt: new Date().toISOString(),
    })

    if (response.transport === 'arrow-ipc-base64' && response.arrowIpcBase64) {
      return base64ToUint8Array(response.arrowIpcBase64)
    }

    const safeRows = response.rows.length > 0 ? response.rows : [{ __empty: 0 }]
    const table = tableFromJSON(safeRows)
    return tableToIPC(table, 'stream')
  }
}

export default function MosaicExplorer({
  dataset,
  locale,
  onTelemetry,
  pushedViewSpec,
}: DataExplorerEngineProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const defaultSql = useMemo(
    () => buildDefaultMosaicSql(dataset.columns),
    [dataset.columns],
  )
  const effectiveSql = pushedViewSpec?.mosaicSql?.trim() || defaultSql
  const fields = useMemo(() => pickDefaultFields(dataset.columns), [dataset.columns])

  const [sqlText, setSqlText] = useState<string>(effectiveSql)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [response, setResponse] = useState<MosaicQueryResponse | null>(null)
  const [sqlLogs, setSqlLogs] = useState<SandboxSqlLogEntry[]>([])
  const [linkedPlotMode, setLinkedPlotMode] = useState<'vgplot' | 'fallback'>('fallback')

  const vgplotHostRef = useRef<HTMLDivElement | null>(null)
  const coldStartReportedRef = useRef(false)
  const onTelemetryRef = useRef(onTelemetry)
  onTelemetryRef.current = onTelemetry

  useEffect(() => {
    setSqlText(effectiveSql)
    setSqlLogs([])
  }, [dataset.datasetKey, effectiveSql])

  const appendLog = useCallback((entry: SandboxSqlLogEntry) => {
    setSqlLogs(prev => [entry, ...prev].slice(0, 8))
  }, [])

  const runSql = useCallback(async (sqlToExecute: string, signal?: AbortSignal) => {
    const trimmed = sqlToExecute.trim()
    if (trimmed.length === 0) return
    setLoading(true)
    setError(null)
    const started = performance.now()
    try {
      const result = await queryMosaicSandbox(
        {
          target: buildDatasetTarget(dataset),
          sql: trimmed,
          format: 'json',
          maxRows: 500,
        },
        signal,
      )
      const elapsed = Math.max(0.1, performance.now() - started)
      const coldStartMs = coldStartReportedRef.current
        ? 0
        : Math.max(0.1, performance.now() - MODULE_LOADED_AT)
      coldStartReportedRef.current = true

      setResponse(result)
      appendLog({
        sql: trimmed,
        rowCount: result.rowCount,
        durationMs: result.durationMs,
        sandboxEnforced: result.sandboxEnforced,
        recordedAt: new Date().toISOString(),
      })

      onTelemetryRef.current({
        engine: 'mosaic',
        datasetKey: dataset.datasetKey,
        coldStartMs: Math.round(coldStartMs * 10) / 10,
        queryLatencyMs: Math.round((result.durationMs > 0 ? result.durationMs : elapsed) * 10) / 10,
        rowCount: result.rowCount,
        heapUsedMb: measureJsHeapMb(),
        transport: 'mosaic-sandbox',
        recordedAt: new Date().toISOString(),
      })
    } catch (err) {
      if (signal?.aborted) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [appendLog, dataset])

  useEffect(() => {
    const controller = new AbortController()
    void runSql(effectiveSql, controller.signal)
    return () => controller.abort()
  }, [effectiveSql, runSql])

  const handleConnectorQueryCompleted = useCallback((entry: SandboxSqlLogEntry) => {
    appendLog(entry)
    const coldStartMs = coldStartReportedRef.current
      ? 0
      : Math.max(0.1, performance.now() - MODULE_LOADED_AT)
    coldStartReportedRef.current = true
    onTelemetryRef.current({
      engine: 'mosaic',
      datasetKey: dataset.datasetKey,
      coldStartMs: Math.round(coldStartMs * 10) / 10,
      queryLatencyMs: Math.round(entry.durationMs * 10) / 10,
      rowCount: entry.rowCount,
      heapUsedMb: measureJsHeapMb(),
      transport: 'mosaic-sandbox',
      recordedAt: entry.recordedAt,
    })
  }, [appendLog, dataset.datasetKey])

  // Mount cross-filtered Mosaic Coordinator + vgplot linked charts in real browsers
  useEffect(() => {
    const host = vgplotHostRef.current
    if (!host) return

    const supportsInteractiveSvg =
      typeof window !== 'undefined'
      && !/jsdom/i.test(navigator.userAgent)
      && typeof SVGElement !== 'undefined'
      && typeof window.matchMedia === 'function'
      && dataset.columns.length > 0

    if (!supportsInteractiveSvg) {
      setLinkedPlotMode('fallback')
      return
    }

    const connector = new ClinMeshMosaicSandboxConnector(
      buildDatasetTarget(dataset),
      dataset.columns,
      handleConnectorQueryCompleted,
    )
    let tornDown = false
    const coordinator = new Coordinator(connector, {
      logger: {
        debug: () => undefined,
        info: () => undefined,
        log: () => undefined,
        warn: (...args) => {
          if (!tornDown) console.warn(...args)
        },
        error: (...args) => {
          if (tornDown) return
          const first = args[0]
          const message = first instanceof Error ? first.message : String(first ?? '')
          if (message.includes('Cleared')) return
          console.error(...args)
        },
        group: () => undefined,
        groupCollapsed: () => undefined,
        groupEnd: () => undefined,
      },
      cache: true,
      consolidate: true,
      preagg: { enabled: false },
    })

    try {
      const vg = createAPIContext({ coordinator })
      const brush = Selection.crossfilter()
      const xCol = fields.xField
      const yCol = fields.yField
      const palette = readChartPalette()

      const primaryChart = vg.plot(
        vg.barY(
          vg.from('dataset', { filterBy: brush }),
          {
            x: xCol,
            y: vg.count(),
            fill: palette[0],
          },
        ),
        vg.toggleX({ as: brush }),
        vg.width(420),
        vg.height(210),
        vg.marginLeft(48),
        vg.marginBottom(38),
      )

      const secondaryChart = yCol && yCol !== xCol
        ? vg.plot(
            vg.rectY(
              vg.from('dataset', { filterBy: brush }),
              {
                x: vg.bin(yCol, { maxbins: 16 }),
                y: vg.count(),
                fill: palette[1],
              },
            ),
            vg.intervalX({ as: brush }),
            vg.width(420),
            vg.height(210),
            vg.marginLeft(48),
            vg.marginBottom(38),
          )
        : null

      const layout = secondaryChart
        ? vg.hconcat(primaryChart, vg.hspace(16), secondaryChart)
        : primaryChart

      if (layout instanceof HTMLElement || layout instanceof SVGElement) {
        host.replaceChildren(layout)
        setLinkedPlotMode('vgplot')
      } else {
        setLinkedPlotMode('fallback')
      }
    } catch {
      setLinkedPlotMode('fallback')
    }

    return () => {
      tornDown = true
      coordinator.clear({ clients: true, cache: true })
      host.replaceChildren()
    }
  }, [dataset, fields.xField, fields.yField, handleConnectorQueryCompleted])

  const resultColumns = useMemo(() => {
    if (!response) return []
    if (response.schema.length > 0) return response.schema.map(c => c.name)
    return Object.keys(response.rows[0] ?? {})
  }, [response])

  const resultRows: readonly TabularRow[] = response?.rows ?? []

  return (
    <div className="flex flex-col gap-4" data-testid="explorer-engine-mosaic">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <NetworkIcon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {zh ? 'Mosaic + vgplot 跨视图联动沙箱引擎' : 'Mosaic + vgplot Cross-Filter Sandbox'}
              </CardTitle>
              <Badge className="gap-1 font-mono text-[10px]" data-testid="mosaic-sandbox-badge" variant="secondary">
                <ShieldCheckIcon aria-hidden="true" className="size-3 text-success" />
                <span>sandboxEnforced: {String(response?.sandboxEnforced ?? true)}</span>
              </Badge>
              <Badge variant="outline">
                {zh ? '单快照 READ_ONLY · 服务端沙箱' : 'Single-Snapshot READ_ONLY · Server Sandbox'}
              </Badge>
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono tabular-nums">
                {response?.rowCount ?? 0} {zh ? '行' : 'rows'} · {Math.round(response?.durationMs ?? 0)}ms
              </span>
              <Button
                disabled={loading}
                onClick={() => void runSql(sqlText)}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '重新执行' : 'Re-run'}</span>
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '使用 @uwdata/mosaic-core Coordinator 自定义 REST Connector，全部查询仅发往 /api/analytics/v1/mosaic/query 只读单快照 DuckDB 沙箱（严禁 ATTACH/COPY/read_*）。'
              : 'Custom @uwdata/mosaic-core Coordinator REST Connector routed exclusively to /api/analytics/v1/mosaic/query isolated read-only DuckDB sandbox.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {error ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '沙箱查询被拦截或失败' : 'Sandbox Query Rejected or Failed'}</AlertTitle>
              <AlertDescription className="font-mono text-xs">{error}</AlertDescription>
            </Alert>
          ) : null}

          {/* Cross-filter linked vgplot area */}
          <div className="rounded-lg border bg-card p-3">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">
                {zh ? 'vgplot 跨视图联动画布（点击柱条或框选区间触发下推联动）' : 'vgplot Linked Cross-Filter Canvas'}
              </span>
              <Badge variant="outline">
                {linkedPlotMode === 'vgplot' ? 'vgplot SVG' : (zh ? '结构化降级视图' : 'Structured Fallback')}
              </Badge>
            </div>
            <div
              className={linkedPlotMode === 'vgplot' ? 'min-h-[220px] w-full overflow-x-auto' : 'hidden'}
              ref={vgplotHostRef}
            />
            {linkedPlotMode === 'fallback' ? (
              <div className="rounded-md border bg-muted/20 p-3 text-xs text-muted-foreground" data-testid="mosaic-fallback-summary">
                {zh
                  ? `联动维度：${quoteSqlIdentifier(fields.xField)}${fields.yField ? ` × ${quoteSqlIdentifier(fields.yField)}` : ''} · 所有 Mosaic Cross-Filter 查询均经服务端单快照只读沙箱校验。`
                  : `Linked dimensions: ${quoteSqlIdentifier(fields.xField)}${fields.yField ? ` × ${quoteSqlIdentifier(fields.yField)}` : ''} · All Mosaic queries execute in the server read-only sandbox.`}
              </div>
            ) : null}
          </div>

          {/* Safe SELECT SQL Inspector */}
          <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <TerminalIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <span>{zh ? '受控只读 SELECT SQL 检查器（仅可查询 dataset 视图）' : 'Safe SELECT SQL Inspector (dataset view only)'}</span>
              </div>
              <Button
                data-testid="mosaic-run-sql-btn"
                disabled={loading}
                onClick={() => void runSql(sqlText)}
                size="xs"
                type="button"
                variant="secondary"
              >
                <PlayIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '运行沙箱 SELECT' : 'Run Sandbox SQL'}</span>
              </Button>
            </div>
            <Textarea
              aria-label={zh ? 'Mosaic 只读 SELECT SQL' : 'Mosaic read-only SELECT SQL'}
              className="min-h-28 font-mono text-xs"
              onChange={e => setSqlText(e.currentTarget.value)}
              value={sqlText}
            />
            {sqlLogs.length > 0 ? (
              <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                <div className="font-medium text-foreground">
                  {zh ? '最近下推至沙箱的 SQL 审计记录：' : 'Recent sandboxed SQL executions:'}
                </div>
                {sqlLogs.slice(0, 3).map((entry, idx) => (
                  <div className="flex items-center justify-between gap-2 rounded border bg-card px-2 py-1 font-mono" key={`${entry.recordedAt}-${idx}`}>
                    <span className="truncate">{entry.sql.replace(/\s+/g, ' ')}</span>
                    <span className="shrink-0 tabular-nums text-success">
                      {entry.rowCount}r · {Math.round(entry.durationMs)}ms · sandbox=true
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          {/* Result Preview Table */}
          <div className="max-h-80 overflow-auto rounded-lg border">
            <Table className="text-xs">
              <TableHeader>
                <TableRow className="bg-muted/40">
                  {resultColumns.slice(0, 10).map(col => (
                    <TableHead className="font-mono text-[11px] font-semibold" key={col}>{col}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {resultRows.length === 0 ? (
                  <TableRow>
                    <TableCell className="py-6 text-center text-muted-foreground" colSpan={Math.max(1, resultColumns.length)}>
                      {loading ? (zh ? '正在单快照沙箱执行查询…' : 'Running sandbox query…') : (zh ? '暂无返回结果' : 'No rows returned')}
                    </TableCell>
                  </TableRow>
                ) : (
                  resultRows.slice(0, 50).map((row, idx) => (
                    <TableRow key={`mosaic-row-${idx}`}>
                      {resultColumns.slice(0, 10).map(col => (
                        <TableCell className="font-mono text-[11px] tabular-nums" key={col}>
                          {formatCellDisplay(row[col])}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
