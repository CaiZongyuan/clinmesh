import type {
  PerspectiveAggregateOp,
  PerspectiveFilter,
  PerspectiveFilterOp,
  PerspectiveVirtualResponse,
} from '@clinmesh/contracts/analytics'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import type { Client as PerspectiveClient, Table as PerspectiveTable } from '@perspective-dev/client'
import type { HTMLPerspectiveViewerElement } from '@perspective-dev/viewer'
import { tableFromIPC } from 'apache-arrow'
import { CircleAlertIcon, FilterIcon, LayersIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { queryPerspectiveVirtual } from '../../api.ts'
import type { DataExplorerEngineProps } from '../../types.ts'
import {
  base64ToArrayBuffer,
  base64ToUint8Array,
  buildDatasetTarget,
  columnarToRows,
  formatCellDisplay,
  measureJsHeapMb,
  pickDefaultFields,
  type TabularCellValue,
  type TabularRow,
} from '../shared.ts'

const MODULE_LOADED_AT = typeof performance !== 'undefined' ? performance.now() : 0

type PerspectiveClientModule = typeof import('@perspective-dev/client').default

let perspectiveInitPromise: Promise<PerspectiveClientModule> | null = null

function ensurePerspectiveInitialized(): Promise<PerspectiveClientModule> {
  if (perspectiveInitPromise === null) {
    perspectiveInitPromise = (async () => {
      const [
        { default: perspective },
        _viewer,
        _css,
        { default: serverWasmUrl },
        { default: viewerWasmUrl },
      ] = await Promise.all([
        import('@perspective-dev/client'),
        import('@perspective-dev/viewer'),
        import('@perspective-dev/viewer/dist/css/pro.css'),
        import('@perspective-dev/server/dist/wasm/perspective-server.wasm?url'),
        import('@perspective-dev/viewer/dist/wasm/perspective-viewer.wasm?url'),
      ])
      await perspective.init({
        server: () => fetch(serverWasmUrl),
        viewer: () => fetch(viewerWasmUrl),
      })
      await customElements.whenDefined('perspective-viewer')
      await import('@perspective-dev/viewer-datagrid')
      await customElements.whenDefined('perspective-viewer-datagrid')
      return perspective
    })().catch(err => {
      perspectiveInitPromise = null
      throw err
    })
  }
  return perspectiveInitPromise
}

type PerspectiveFormat = 'columnar-json' | 'arrow-ipc'

const AGGREGATE_OPS: readonly PerspectiveAggregateOp[] = [
  'count',
  'avg',
  'sum',
  'min',
  'max',
  'distinct count',
]

const FILTER_OPS: readonly PerspectiveFilterOp[] = [
  '==',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'contains',
  'is null',
  'is not null',
]

function isPerspectiveFormat(value: string | null): value is PerspectiveFormat {
  return value === 'columnar-json' || value === 'arrow-ipc'
}

function isAggregateOp(value: string): value is PerspectiveAggregateOp {
  return AGGREGATE_OPS.some(op => op === value)
}

function isFilterOp(value: string): value is PerspectiveFilterOp {
  return FILTER_OPS.some(op => op === value)
}

function toCellValue(raw: unknown): TabularCellValue {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw
  return String(raw)
}

function decodePerspectiveResponseRows(response: PerspectiveVirtualResponse): {
  readonly columns: readonly string[]
  readonly rows: TabularRow[]
  readonly arrowByteLength: number | null
} {
  if (response.transport === 'arrow-ipc-base64' && response.arrowIpcBase64) {
    try {
      const bytes = base64ToUint8Array(response.arrowIpcBase64)
      const arrowTable = tableFromIPC(bytes)
      const columns = arrowTable.schema.fields.map(field => field.name)
      const rows: TabularRow[] = []
      const count = Math.min(arrowTable.numRows, 200)
      for (let i = 0; i < count; i += 1) {
        const row: TabularRow = {}
        for (const colName of columns) {
          const vec = arrowTable.getChild(colName)
          row[colName] = toCellValue(vec ? vec.get(i) : null)
        }
        rows.push(row)
      }
      return { columns, rows, arrowByteLength: bytes.byteLength }
    } catch {
      // Fallback to columnar payload if present
    }
  }
  const cols = response.schema.length > 0
    ? response.schema.map(c => c.name)
    : Object.keys(response.columns)
  return {
    columns: cols,
    rows: columnarToRows(response),
    arrowByteLength: null,
  }
}

export default function PerspectiveExplorer({
  dataset,
  locale,
  onTelemetry,
  pushedViewSpec,
}: DataExplorerEngineProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const defaults = useMemo(() => pickDefaultFields(dataset.columns), [dataset.columns])

  const [format, setFormat] = useState<PerspectiveFormat>('columnar-json')
  const [groupByCol, setGroupByCol] = useState<string>(defaults.xField)
  const [splitByCol, setSplitByCol] = useState<string>('__none__')
  const [metricCol, setMetricCol] = useState<string>(defaults.yField ?? defaults.xField)
  const [aggregateOp, setAggregateOp] = useState<PerspectiveAggregateOp>(defaults.yField ? 'avg' : 'count')
  const [filters, setFilters] = useState<PerspectiveFilter[]>([])
  const [draftFilterCol, setDraftFilterCol] = useState<string>(defaults.xField)
  const [draftFilterOp, setDraftFilterOp] = useState<PerspectiveFilterOp>('!=')
  const [draftFilterVal, setDraftFilterVal] = useState<string>('')
  const [limit, setLimit] = useState<number>(500)

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filterError, setFilterError] = useState<string | null>(null)
  const [viewerError, setViewerError] = useState<string | null>(null)
  const [response, setResponse] = useState<PerspectiveVirtualResponse | null>(null)
  const [viewerMode, setViewerMode] = useState<'wasm-viewer' | 'fallback-grid'>('fallback-grid')

  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewerElRef = useRef<HTMLPerspectiveViewerElement | null>(null)
  const workerRef = useRef<PerspectiveClient | null>(null)
  const workerPromiseRef = useRef<Promise<PerspectiveClient> | null>(null)
  const tableRef = useRef<PerspectiveTable | null>(null)
  const mountTaskRef = useRef<Promise<void> | null>(null)
  const mountedRef = useRef(true)
  const coldStartReportedRef = useRef(false)
  const onTelemetryRef = useRef(onTelemetry)
  onTelemetryRef.current = onTelemetry

  useEffect(() => {
    const next = pickDefaultFields(dataset.columns)
    const hasCol = (col: string | undefined): col is string =>
      Boolean(col && dataset.columns.some(c => c.name === col))
    if (pushedViewSpec) {
      const vc = pushedViewSpec.perspectiveViewConfig
      const firstGroup = vc?.groupBy[0] ?? pushedViewSpec.xField
      const firstSplit = vc?.splitBy[0] ?? pushedViewSpec.colorField
      const aggEntries = vc?.aggregates ? Object.entries(vc.aggregates) : []
      const firstAggCol = aggEntries[0]?.[0] ?? pushedViewSpec.yField
      const firstAggOp = aggEntries[0]?.[1] ?? pushedViewSpec.aggregate
      setGroupByCol(hasCol(firstGroup) ? firstGroup : next.xField)
      setSplitByCol(hasCol(firstSplit) && firstSplit !== firstGroup ? firstSplit : '__none__')
      setMetricCol(hasCol(firstAggCol) ? firstAggCol : (next.yField ?? next.xField))
      setAggregateOp(firstAggOp ?? (next.yField ? 'avg' : 'count'))
      setDraftFilterCol(hasCol(firstGroup) ? firstGroup : next.xField)
      setFilters(vc?.filters ? [...vc.filters] : [])
      if (vc?.limit && vc.limit >= 1 && vc.limit <= 5000) {
        setLimit(vc.limit)
      }
      setFilterError(null)
      return
    }
    setGroupByCol(next.xField)
    setSplitByCol('__none__')
    setMetricCol(next.yField ?? next.xField)
    setAggregateOp(next.yField ? 'avg' : 'count')
    setDraftFilterCol(next.xField)
    setFilters([])
    setFilterError(null)
  }, [dataset.columns, dataset.datasetKey, pushedViewSpec])

  const fetchSlice = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError(null)
    const started = performance.now()
    try {
      const hasCol = (colName: string): boolean => dataset.columns.some(c => c.name === colName)
      const groupBy = groupByCol !== '__none__' && hasCol(groupByCol) ? [groupByCol] : []
      const splitBy = splitByCol !== '__none__' && splitByCol !== groupByCol && hasCol(splitByCol)
        ? [splitByCol]
        : []
      const aggregates: Record<string, PerspectiveAggregateOp> =
        metricCol && metricCol !== '__none__' && hasCol(metricCol) ? { [metricCol]: aggregateOp } : {}

      const result = await queryPerspectiveVirtual(
        {
          target: buildDatasetTarget(dataset),
          format,
          viewConfig: {
            groupBy,
            splitBy,
            columns: [],
            aggregates,
            filters,
            sort: [],
            limit,
            offset: 0,
          },
        },
        signal,
      )

      const elapsed = Math.max(0.1, performance.now() - started)
      const coldStartMs = coldStartReportedRef.current
        ? 0
        : Math.max(0.1, performance.now() - MODULE_LOADED_AT)
      coldStartReportedRef.current = true

      setResponse(result)
      onTelemetryRef.current({
        engine: 'perspective',
        datasetKey: dataset.datasetKey,
        coldStartMs: Math.round(coldStartMs * 10) / 10,
        queryLatencyMs: Math.round((result.durationMs > 0 ? result.durationMs : elapsed) * 10) / 10,
        rowCount: result.rowCount,
        heapUsedMb: measureJsHeapMb(),
        transport: result.transport === 'arrow-ipc-base64' ? 'arrow-ipc' : 'columnar-json',
        cacheHit: result.cacheHit,
        recordedAt: new Date().toISOString(),
      })
    } catch (err) {
      if (signal?.aborted) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [aggregateOp, dataset, filters, format, groupByCol, limit, metricCol, splitByCol])

  useEffect(() => {
    const controller = new AbortController()
    void fetchSlice(controller.signal)
    return () => controller.abort()
  }, [fetchSlice])

  const decoded = useMemo(
    () => (response ? decodePerspectiveResponseRows(response) : { columns: [], rows: [], arrowByteLength: null }),
    [response],
  )

  const getOrCreateWorker = useCallback((): Promise<PerspectiveClient> => {
    if (workerRef.current !== null) {
      return Promise.resolve(workerRef.current)
    }
    if (workerPromiseRef.current === null) {
      workerPromiseRef.current = ensurePerspectiveInitialized()
        .then(perspective => perspective.worker())
        .then(client => {
          if (!mountedRef.current) {
            void Promise.resolve(client.terminate()).catch(() => {})
            throw new Error('PerspectiveExplorer unmounted during worker creation')
          }
          workerRef.current = client
          return client
        })
        .catch(err => {
          workerPromiseRef.current = null
          throw err
        })
    }
    return workerPromiseRef.current
  }, [])

  // Dynamically initialize WASM once, reuse a single Perspective Worker per mount, and render server-computed slices flat
  useEffect(() => {
    const host = hostRef.current
    if (!host || !response) return

    const supportsNativePerspective =
      typeof window !== 'undefined'
      && typeof Worker !== 'undefined'
      && typeof WebAssembly !== 'undefined'
      && typeof customElements !== 'undefined'
      && !/jsdom/i.test(navigator.userAgent)

    if (!supportsNativePerspective) {
      setViewerError(null)
      setViewerMode('fallback-grid')
      return
    }

    let disposed = false

    const mountViewer = async () => {
      try {
        setViewerError(null)
        const client = await getOrCreateWorker()
        if (disposed || !mountedRef.current) return

        const restoreColumns = Object.keys(response.columns).length > 0
          ? Object.keys(response.columns)
          : response.schema.map(c => c.name)

        if (restoreColumns.length === 0) {
          if (!disposed && mountedRef.current) {
            setViewerMode('fallback-grid')
          }
          return
        }

        const payload: ArrayBuffer | Record<string, unknown[]> =
          response.transport === 'arrow-ipc-base64' && response.arrowIpcBase64
            ? base64ToArrayBuffer(response.arrowIpcBase64)
            : response.columns

        const nextTable = await client.table(payload)
        if (disposed || !mountedRef.current) {
          await nextTable.delete().catch(() => {})
          return
        }

        let viewer = viewerElRef.current
        if (!viewer) {
          viewer = document.createElement('perspective-viewer')
          viewer.style.width = '100%'
          viewer.style.height = '420px'
          host.replaceChildren(viewer)
          viewerElRef.current = viewer
        }

        const prevTable = tableRef.current
        await viewer.load(nextTable)
        tableRef.current = nextTable
        if (prevTable && prevTable !== nextTable) {
          await prevTable.delete().catch(() => {})
        }
        if (disposed || !mountedRef.current) return

        // Server-side /api/analytics/v1/perspective/virtual already executed groupBy/splitBy/aggregates in DuckDB.
        // Display the server-computed virtual slice directly without re-aggregating rows in client WASM.
        await viewer.restore({
          plugin: 'Datagrid',
          group_by: [],
          split_by: [],
          columns: restoreColumns,
        })
        if (!disposed && mountedRef.current) {
          setViewerMode('wasm-viewer')
        }
      } catch (err) {
        if (!disposed && mountedRef.current) {
          setViewerMode('fallback-grid')
          setViewerError(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const task = mountViewer().finally(() => {
      if (mountTaskRef.current === task) {
        mountTaskRef.current = null
      }
    })
    mountTaskRef.current = task

    return () => {
      disposed = true
    }
  }, [getOrCreateWorker, response])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const pendingMount = mountTaskRef.current
      void (async () => {
        try {
          await pendingMount
        } catch {
          // Ignore in-flight mount errors during teardown
        }
        const viewer = viewerElRef.current
        const table = tableRef.current
        const worker = workerRef.current
        viewerElRef.current = null
        tableRef.current = null
        workerRef.current = null
        workerPromiseRef.current = null
        try {
          await viewer?.delete()
        } catch {
          // Ignore teardown errors on disposed viewer
        }
        try {
          await table?.delete()
        } catch {
          // Ignore teardown errors on disposed table
        }
        try {
          await Promise.resolve(worker?.terminate())
        } catch {
          // Ignore teardown errors on terminated worker
        }
      })()
    }
  }, [])

  const handleAddFilter = () => {
    if (!draftFilterCol) return
    const needsValue = draftFilterOp !== 'is null' && draftFilterOp !== 'is not null'
    const trimmedVal = draftFilterVal.trim()
    if (needsValue && trimmedVal.length === 0) {
      setFilterError(
        zh
          ? `筛选运算符 "${draftFilterOp}" 需要填写非空值。`
          : `Filter operator "${draftFilterOp}" requires a non-empty value.`,
      )
      return
    }
    setFilterError(null)
    const numericVal = Number(trimmedVal)
    const parsedValue =
      !needsValue
        ? undefined
        : Number.isFinite(numericVal) && draftFilterOp !== 'contains'
          ? numericVal
          : trimmedVal

    setFilters(prev => [
      ...prev,
      {
        column: draftFilterCol,
        op: draftFilterOp,
        ...(parsedValue !== undefined ? { value: parsedValue } : {}),
      },
    ])
    setDraftFilterVal('')
  }

  return (
    <div className="flex flex-col gap-4" data-testid="explorer-engine-perspective">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <LayersIcon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {zh ? 'Perspective Virtual Server 透视引擎' : 'Perspective Virtual Server Pivot Engine'}
              </CardTitle>
              <Badge variant="outline">
                {response?.transport ?? format}
              </Badge>
              {decoded.arrowByteLength !== null ? (
                <Badge className="font-mono text-[10px]" variant="secondary">
                  Arrow IPC {(decoded.arrowByteLength / 1024).toFixed(1)} KiB
                </Badge>
              ) : null}
              {response?.cacheHit ? (
                <Badge variant="secondary">{zh ? '缓存命中' : 'Cache Hit'}</Badge>
              ) : null}
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono tabular-nums">
                {response?.rowCount ?? 0} / {response?.totalRowsEstimate ?? 0} {zh ? '行' : 'rows'} · {Math.round(response?.durationMs ?? 0)}ms
              </span>
              <Button
                disabled={loading}
                onClick={() => void fetchSlice()}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '重新拉取视口' : 'Refresh Slice'}</span>
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '由 /api/analytics/v1/perspective/virtual 服务端 DuckDB 下推 groupBy / splitBy / aggregates / filters，支持 Columnar JSON 与 Arrow IPC 双传输模式。'
              : 'Server-pushed DuckDB pivot slices via /api/analytics/v1/perspective/virtual supporting Columnar JSON and Arrow IPC.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {/* Pivot & Transport Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label={zh ? '传输格式' : 'Wire format'}
              onValueChange={val => {
                if (isPerspectiveFormat(val)) setFormat(val)
              }}
              value={format}
            >
              <SegmentedControlItem value="columnar-json">Columnar JSON</SegmentedControlItem>
              <SegmentedControlItem value="arrow-ipc">Arrow IPC</SegmentedControlItem>
            </SegmentedControl>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">groupBy</span>
              <Select onValueChange={v => { if (v) setGroupByCol(v) }} value={groupByCol}>
                <SelectTrigger aria-label="groupBy" className="h-7 w-36 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">{zh ? '（原始明细）' : '(Raw rows)'}</SelectItem>
                  {dataset.columns.map(col => (
                    <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">splitBy</span>
              <Select onValueChange={v => { if (v) setSplitByCol(v) }} value={splitByCol}>
                <SelectTrigger aria-label="splitBy" className="h-7 w-36 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">{zh ? '（不拆列）' : '(None)'}</SelectItem>
                  {dataset.columns.map(col => (
                    <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">{zh ? '聚合列' : 'Aggregate'}</span>
              <Select onValueChange={v => { if (v) setMetricCol(v) }} value={metricCol}>
                <SelectTrigger aria-label={zh ? '聚合指标列' : 'Aggregate column'} className="h-7 w-32 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {dataset.columns.map(col => (
                    <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                onValueChange={v => { if (v && isAggregateOp(v)) setAggregateOp(v) }}
                value={aggregateOp}
              >
                <SelectTrigger aria-label={zh ? '聚合函数' : 'Aggregate operator'} className="h-7 w-28 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {AGGREGATE_OPS.map(op => (
                    <SelectItem key={op} value={op}>{op}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">Limit</span>
              <Select
                onValueChange={v => {
                  const parsed = Number(v)
                  if (Number.isFinite(parsed) && parsed > 0) setLimit(parsed)
                }}
                value={String(limit)}
              >
                <SelectTrigger aria-label="Limit" className="h-7 w-24 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="200">200</SelectItem>
                  <SelectItem value="500">500</SelectItem>
                  <SelectItem value="2000">2,000</SelectItem>
                  <SelectItem value="5000">5,000</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Filter Builder */}
          <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-2">
            <FilterIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
            <Select onValueChange={v => { if (v) setDraftFilterCol(v) }} value={draftFilterCol}>
              <SelectTrigger aria-label={zh ? '筛选列' : 'Filter column'} className="h-7 w-32 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {dataset.columns.map(col => (
                  <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              onValueChange={v => {
                if (v && isFilterOp(v)) {
                  setDraftFilterOp(v)
                  setFilterError(null)
                }
              }}
              value={draftFilterOp}
            >
              <SelectTrigger aria-label={zh ? '筛选运算符' : 'Filter operator'} className="h-7 w-28 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {FILTER_OPS.map(op => (
                  <SelectItem key={op} value={op}>{op}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              aria-label={zh ? '筛选值' : 'Filter value'}
              className="h-7 w-36 text-xs"
              disabled={draftFilterOp === 'is null' || draftFilterOp === 'is not null'}
              onChange={e => {
                setDraftFilterVal(e.currentTarget.value)
                if (filterError) setFilterError(null)
              }}
              placeholder={zh ? '筛选值…' : 'Value…'}
              value={draftFilterVal}
            />
            <Button data-testid="perspective-add-filter-btn" onClick={handleAddFilter} size="xs" type="button" variant="outline">
              <PlusIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '添加筛选' : 'Add Filter'}</span>
            </Button>
            {filters.map((f, idx) => (
              <Badge className="gap-1 font-mono text-[11px]" key={`${f.column}-${f.op}-${idx}`} variant="secondary">
                <span>{f.column} {f.op} {f.value ?? ''}</span>
                <Button
                  aria-label={zh ? '移除筛选' : 'Remove filter'}
                  className="size-4 p-0"
                  onClick={() => setFilters(prev => prev.filter((_, i) => i !== idx))}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon aria-hidden="true" className="size-2.5" />
                </Button>
              </Badge>
            ))}
          </div>

          {filterError ? (
            <Alert data-testid="perspective-filter-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '筛选条件无效' : 'Invalid Filter'}</AlertTitle>
              <AlertDescription className="text-xs">{filterError}</AlertDescription>
            </Alert>
          ) : null}

          {error ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? 'Perspective 视口查询失败' : 'Perspective Virtual Query Failed'}</AlertTitle>
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          ) : null}

          {viewerError ? (
            <Alert data-testid="perspective-viewer-init-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? 'Perspective WASM 视图初始化失败，已降级为结构化网格' : 'Perspective WASM Viewer Initialization Failed (Using Fallback Grid)'}</AlertTitle>
              <AlertDescription className="font-mono text-xs">{viewerError}</AlertDescription>
            </Alert>
          ) : null}

          {/* Real <perspective-viewer> mount target */}
          <div
            className={viewerMode === 'wasm-viewer' ? 'min-h-[420px] w-full overflow-hidden rounded-lg border bg-card' : 'hidden'}
            ref={hostRef}
          />

          {/* Graceful Virtual Grid Fallback (jsdom / non-WASM environments) */}
          {viewerMode === 'fallback-grid' ? (
            <div className="flex flex-col gap-2" data-testid="perspective-fallback-grid">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {zh
                    ? 'Perspective Virtual Slice 网格视图（WebAssembly/CustomElement 不可用时自动降级展示服务端下推结果）'
                    : 'Perspective Virtual Slice Grid (structured fallback when WASM/CustomElements are unavailable)'}
                </span>
                {response?.truncated ? (
                  <Badge variant="outline">{zh ? '已按视口截断' : 'Viewport Truncated'}</Badge>
                ) : null}
              </div>
              <div className="max-h-96 overflow-auto rounded-lg border">
                <Table className="text-xs">
                  <TableHeader>
                    <TableRow className="bg-muted/40">
                      {decoded.columns.slice(0, 10).map(col => (
                        <TableHead className="font-mono text-[11px] font-semibold" key={col}>{col}</TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {decoded.rows.length === 0 ? (
                      <TableRow>
                        <TableCell className="py-6 text-center text-muted-foreground" colSpan={Math.max(1, decoded.columns.length)}>
                          {loading ? (zh ? '正在加载虚拟视口…' : 'Loading virtual slice…') : (zh ? '暂无数据行' : 'No rows')}
                        </TableCell>
                      </TableRow>
                    ) : (
                      decoded.rows.slice(0, 50).map((row, rIdx) => (
                        <TableRow key={`psp-row-${rIdx}`}>
                          {decoded.columns.slice(0, 10).map(col => (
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
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}
