import type {
  PerspectiveAggregateOp,
  PerspectiveVirtualResponse,
} from '@clinmesh/contracts/analytics'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { DataTable, type DataTableColumn } from '@clinmesh/ui/components/data-table'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import {
  BarController,
  BarElement,
  CategoryScale,
  Chart as ChartJs,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
  type ChartConfiguration,
} from 'chart.js'
import { BarChart3Icon, CircleAlertIcon, RefreshCwIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  queryPerspectiveVirtual,
  runAnalyticsSemanticBatch,
} from '../../api.ts'
import type { DataExplorerEngineProps, ExplorerTransportKind } from '../../types.ts'
import {
  buildDatasetTarget,
  columnarToRows,
  formatCellDisplay,
  measureJsHeapMb,
  pickDefaultFields,
  readChartPalette,
  readSemanticCssColor,
  type TabularRow,
} from '../shared.ts'

ChartJs.register(
  BarController,
  BarElement,
  CategoryScale,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
)

const MODULE_LOADED_AT = typeof performance !== 'undefined' ? performance.now() : 0

type ChartKind = 'bar' | 'line'
type QuerySourceMode = 'virtual' | 'semantic'

interface IndexedTabularRow {
  readonly __rowId: string
  readonly data: TabularRow
}

const AGGREGATE_OPTIONS: readonly PerspectiveAggregateOp[] = [
  'count',
  'avg',
  'sum',
  'min',
  'max',
]

function isChartKind(value: string | null): value is ChartKind {
  return value === 'bar' || value === 'line'
}

function isAggregateOp(value: string | null): value is PerspectiveAggregateOp {
  return value === 'count' || value === 'avg' || value === 'sum' || value === 'min' || value === 'max' || value === 'distinct count'
}

function isQuerySourceMode(value: string | null): value is QuerySourceMode {
  return value === 'virtual' || value === 'semantic'
}

export default function ChartJsExplorer({
  dataset,
  locale,
  onTelemetry,
  pushedViewSpec,
}: DataExplorerEngineProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const defaults = useMemo(() => pickDefaultFields(dataset.columns), [dataset.columns])

  const [chartKind, setChartKind] = useState<ChartKind>('bar')
  const [sourceMode, setSourceMode] = useState<QuerySourceMode>('virtual')
  const [xField, setXField] = useState<string>(defaults.xField)
  const [yField, setYField] = useState<string>(defaults.yField ?? defaults.xField)
  const [aggregate, setAggregate] = useState<PerspectiveAggregateOp>(defaults.yField ? 'avg' : 'count')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rows, setRows] = useState<TabularRow[]>([])
  const [schemaCols, setSchemaCols] = useState<readonly string[]>([])
  const [lastDurationMs, setLastDurationMs] = useState<number>(0)
  const [lastCacheHit, setLastCacheHit] = useState<boolean>(false)
  const [canvasFailed, setCanvasFailed] = useState(false)
  const [themeTick, setThemeTick] = useState(0)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const chartRef = useRef<ChartJs | null>(null)
  const chartKindRef = useRef<ChartKind | null>(null)
  const coldStartReportedRef = useRef(false)
  const onTelemetryRef = useRef(onTelemetry)
  onTelemetryRef.current = onTelemetry

  useEffect(() => {
    const next = pickDefaultFields(dataset.columns)
    const hasCol = (col: string | undefined): col is string =>
      Boolean(col && dataset.columns.some(c => c.name === col))
    if (pushedViewSpec) {
      if (pushedViewSpec.chartType === 'line' || pushedViewSpec.chartType === 'bar') {
        setChartKind(pushedViewSpec.chartType)
      }
      setXField(hasCol(pushedViewSpec.xField) ? pushedViewSpec.xField : next.xField)
      setYField(hasCol(pushedViewSpec.yField) ? pushedViewSpec.yField : (next.yField ?? next.xField))
      setAggregate(pushedViewSpec.aggregate ?? (next.yField ? 'avg' : 'count'))
      return
    }
    setXField(next.xField)
    setYField(next.yField ?? next.xField)
    setAggregate(next.yField ? 'avg' : 'count')
  }, [dataset.columns, dataset.datasetKey, pushedViewSpec])

  useEffect(() => {
    if (dataset.modelId === undefined && sourceMode === 'semantic') {
      setSourceMode('virtual')
    }
  }, [dataset.modelId, sourceMode])

  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setThemeTick(t => t + 1))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-theme-option-palette', 'data-motion', 'style'],
    })
    return () => observer.disconnect()
  }, [])

  const runQuery = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError(null)
    const started = performance.now()
    try {
      let nextRows: TabularRow[] = []
      let nextCols: string[] = []
      let serverDurationMs = 0
      let cacheHit = false
      let transport: ExplorerTransportKind = 'columnar-json'

      if (sourceMode === 'semantic' && dataset.modelId !== undefined) {
        transport = 'semantic-batch'
        const aggFn = aggregate === 'distinct count' ? 'count_distinct' : aggregate
        const measureId = `${aggFn}_${yField}`
        const res = await runAnalyticsSemanticBatch(
          {
            includeProfile: true,
            queries: [
              {
                id: 'explorer_baseline',
                title: dataset.title,
                model: dataset.modelId,
                dimensions: xField ? [xField] : [],
                measures: [
                  {
                    id: measureId,
                    label: `${aggregate}(${yField})`,
                    agg: aggFn,
                    ...(aggFn === 'count' ? {} : { field: yField }),
                  },
                ],
                filters: [],
                orderBy: [{ field: measureId, direction: 'desc' }],
                limit: 100,
              },
            ],
          },
          signal,
        )
        const queryResult = res.results.explorer_baseline
        if (queryResult) {
          nextRows = queryResult.rows
          nextCols = Object.keys(queryResult.rows[0] ?? {})
          serverDurationMs = queryResult.profile.durationMs
          cacheHit = queryResult.profile.cacheHit
        }
      } else {
        const target = buildDatasetTarget(dataset)
        const response: PerspectiveVirtualResponse = await queryPerspectiveVirtual(
          {
            target,
            format: 'columnar-json',
            viewConfig: {
              groupBy: xField ? [xField] : [],
              splitBy: [],
              columns: yField && yField !== xField ? [xField, yField] : (xField ? [xField] : []),
              aggregates: yField ? { [yField]: aggregate } : {},
              filters: [],
              sort: [],
              limit: 200,
              offset: 0,
            },
          },
          signal,
        )
        nextRows = columnarToRows(response)
        nextCols = response.schema.map(c => c.name)
        serverDurationMs = response.durationMs
        cacheHit = response.cacheHit
      }

      const elapsed = Math.max(0.1, performance.now() - started)
      const coldStartMs = coldStartReportedRef.current
        ? 0
        : Math.max(0.1, performance.now() - MODULE_LOADED_AT)
      coldStartReportedRef.current = true

      setRows(nextRows)
      setSchemaCols(nextCols)
      setLastDurationMs(Math.round(serverDurationMs || elapsed))
      setLastCacheHit(cacheHit)

      onTelemetryRef.current({
        engine: 'chartjs',
        datasetKey: dataset.datasetKey,
        coldStartMs: Math.round(coldStartMs * 10) / 10,
        queryLatencyMs: Math.round((serverDurationMs > 0 ? serverDurationMs : elapsed) * 10) / 10,
        rowCount: nextRows.length,
        heapUsedMb: measureJsHeapMb(),
        transport,
        cacheHit,
        recordedAt: new Date().toISOString(),
      })
    } catch (err) {
      if (signal?.aborted) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [aggregate, dataset, sourceMode, xField, yField])

  useEffect(() => {
    const controller = new AbortController()
    void runQuery(controller.signal)
    return () => controller.abort()
  }, [runQuery])

  // Unmount cleanup for reused Chart.js instance
  useEffect(() => {
    return () => {
      chartRef.current?.destroy()
      chartRef.current = null
      chartKindRef.current = null
    }
  }, [])

  const chartSeries = useMemo(() => {
    const slice = rows.slice(0, 30)
    const labelCol = schemaCols.includes(xField) ? xField : (schemaCols[0] ?? xField)
    const numericCol = schemaCols.find(col => col !== labelCol && slice.some(r => typeof r[col] === 'number'))
      ?? (schemaCols.includes(yField) ? yField : schemaCols[1] ?? labelCol)

    const labels = slice.map((row, idx) => {
      const val = row[labelCol]
      return val === null || val === undefined ? `#${idx + 1}` : String(val)
    })
    const values = slice.map(row => {
      const val = row[numericCol]
      if (typeof val === 'number' && Number.isFinite(val)) return val
      const num = Number(val)
      return Number.isFinite(num) ? num : 0
    })
    return { labels, values, metricLabel: numericCol }
  }, [rows, schemaCols, xField, yField])

  // Update Chart.js instance in-place when chartKind is unchanged
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const palette = readChartPalette()
    const borderColor = readSemanticCssColor('--border')
    const textColor = readSemanticCssColor('--muted-foreground')
    const primaryColor = palette[0]

    const datasets: ChartConfiguration['data']['datasets'] = [
      {
        label: chartSeries.metricLabel,
        data: [...chartSeries.values],
        borderColor: primaryColor,
        backgroundColor: primaryColor,
        borderWidth: chartKind === 'line' ? 2 : 0,
        borderRadius: chartKind === 'bar' ? 4 : 0,
        tension: 0.25,
        pointRadius: chartKind === 'line' ? 3 : 0,
      },
    ]

    const options: NonNullable<ChartConfiguration['options']> = {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: {
          display: true,
          labels: { color: textColor, boxWidth: 10, font: { size: 11 } },
        },
      },
      scales: {
        x: {
          ticks: { color: textColor, font: { size: 11 } },
          grid: { display: false },
        },
        y: {
          ticks: { color: textColor, font: { size: 11 } },
          grid: { color: borderColor },
        },
      },
    }

    if (chartRef.current !== null && chartKindRef.current === chartKind) {
      try {
        setCanvasFailed(false)
        chartRef.current.data.labels = [...chartSeries.labels]
        chartRef.current.data.datasets = datasets
        chartRef.current.options = options
        chartRef.current.update('none')
      } catch {
        try {
          chartRef.current.destroy()
        } catch {
          // Ignore destroy failure on broken Chart.js instance
        }
        chartRef.current = null
        chartKindRef.current = null
        setCanvasFailed(true)
      }
      return
    }

    if (chartRef.current !== null) {
      chartRef.current.destroy()
      chartRef.current = null
      chartKindRef.current = null
    }

    try {
      setCanvasFailed(false)
      chartRef.current = new ChartJs(ctx, {
        type: chartKind,
        data: {
          labels: [...chartSeries.labels],
          datasets,
        },
        options,
      })
      chartKindRef.current = chartKind
    } catch {
      chartRef.current = null
      chartKindRef.current = null
      setCanvasFailed(true)
    }
  }, [chartKind, chartSeries, themeTick])

  const indexedRows = useMemo<IndexedTabularRow[]>(
    () => rows.map((data, index) => ({ __rowId: `row-${index}`, data })),
    [rows],
  )

  const tableColumns = useMemo<readonly DataTableColumn<IndexedTabularRow>[]>(() => {
    const cols = schemaCols.length > 0 ? schemaCols : dataset.columns.map(c => c.name)
    return cols.slice(0, 10).map(col => ({
      id: col,
      header: col,
      sortValue: row => {
        const val = row.data[col]
        if (typeof val === 'number') return val
        if (val === null || val === undefined) return ''
        return String(val)
      },
      cellClassName: 'font-mono text-xs tabular-nums',
      cell: row => formatCellDisplay(row.data[col]),
    }))
  }, [dataset.columns, schemaCols])

  return (
    <div className="flex flex-col gap-4" data-testid="explorer-engine-chartjs">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BarChart3Icon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {zh ? 'Chart.js + DataTable（轻量化基线引擎）' : 'Chart.js + DataTable (Baseline)'}
              </CardTitle>
              <Badge variant="outline">
                {sourceMode === 'semantic' ? 'semantic/batch' : 'perspective/virtual'}
              </Badge>
              {lastCacheHit ? (
                <Badge variant="secondary">{zh ? '缓存命中' : 'Cache Hit'}</Badge>
              ) : null}
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono tabular-nums">
                {rows.length} {zh ? '行' : 'rows'} · {lastDurationMs}ms
              </span>
              <Button
                disabled={loading}
                onClick={() => void runQuery()}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '重新查询' : 'Refresh'}</span>
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '复用了实例就地更新（update("none")）的 Chart.js 画布与 @clinmesh/ui DataTable，作为性能与体积对照基线。'
              : 'In-place Chart.js instance reuse paired with @clinmesh/ui DataTable as the performance and footprint baseline.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label={zh ? '图表类型' : 'Chart type'}
              onValueChange={val => {
                if (isChartKind(val)) setChartKind(val)
              }}
              value={chartKind}
            >
              <SegmentedControlItem value="bar">{zh ? '柱状图' : 'Bar'}</SegmentedControlItem>
              <SegmentedControlItem value="line">{zh ? '折线图' : 'Line'}</SegmentedControlItem>
            </SegmentedControl>

            {dataset.modelId !== undefined ? (
              <SegmentedControl
                aria-label={zh ? '查询端点模式' : 'Query endpoint mode'}
                onValueChange={val => {
                  if (isQuerySourceMode(val)) setSourceMode(val)
                }}
                value={sourceMode}
              >
                <SegmentedControlItem data-testid="chartjs-source-virtual" value="virtual">Virtual API</SegmentedControlItem>
                <SegmentedControlItem data-testid="chartjs-source-semantic" value="semantic">Semantic Batch</SegmentedControlItem>
              </SegmentedControl>
            ) : null}

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">{zh ? '分组列' : 'Group X'}</span>
              <Select onValueChange={v => { if (v) setXField(v) }} value={xField}>
                <SelectTrigger aria-label={zh ? '分组列' : 'Group X column'} className="h-7 w-36 text-xs" data-testid="chartjs-x-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {dataset.columns.map(col => (
                    <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">{zh ? '指标列' : 'Metric Y'}</span>
              <Select onValueChange={v => { if (v) setYField(v) }} value={yField}>
                <SelectTrigger aria-label={zh ? '指标列' : 'Metric Y column'} className="h-7 w-36 text-xs" data-testid="chartjs-y-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {dataset.columns.map(col => (
                    <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">{zh ? '聚合' : 'Agg'}</span>
              <Select
                onValueChange={v => { if (v && isAggregateOp(v)) setAggregate(v) }}
                value={aggregate}
              >
                <SelectTrigger aria-label={zh ? '聚合函数' : 'Aggregate function'} className="h-7 w-28 text-xs" data-testid="chartjs-agg-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {AGGREGATE_OPTIONS.map(op => (
                    <SelectItem key={op} value={op}>{op}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {error ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '查询失败' : 'Query Failed'}</AlertTitle>
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          ) : null}

          <div className="rounded-lg border bg-card p-3">
            <div className={canvasFailed ? 'hidden' : 'h-60 w-full'}>
              <canvas
                aria-label={
                  zh
                    ? `${dataset.title} ${chartKind === 'line' ? '折线图' : '柱状图'}`
                    : `${dataset.title} ${chartKind} chart`
                }
                ref={canvasRef}
                role="img"
              />
            </div>
            {canvasFailed ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                {zh ? '当前运行环境不支持 Canvas 2D，已展示下方结构化数据表。' : 'Canvas 2D unavailable; inspect structured rows below.'}
              </div>
            ) : null}
          </div>

          <DataTable
            ariaLabel={zh ? 'Chart.js 探索结果表' : 'Chart.js explorer result table'}
            columns={tableColumns}
            emptyState={zh ? '当前查询无返回行。' : 'No rows returned.'}
            getRowId={row => row.__rowId}
            loading={loading}
            loadingText={zh ? '正在执行基线分析查询…' : 'Running baseline query…'}
            pageSize={10}
            rows={indexedRows}
          />
        </CardContent>
      </Card>
    </div>
  )
}
