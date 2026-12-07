import type { AnalyticsColumn, PerspectiveAggregateOp } from '@clinmesh/contracts/analytics'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { CheckCircle2Icon, CircleAlertIcon, Code2Icon, PlayIcon, RefreshCwIcon, SparklesIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import vegaEmbed, { type Result as VegaEmbedResult } from 'vega-embed'
import { compile as compileVegaLite, type TopLevelSpec } from 'vega-lite'
import { z } from 'zod'
import { queryPerspectiveVirtual } from '../../api.ts'
import type { DataExplorerEngineProps } from '../../types.ts'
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

const MODULE_LOADED_AT = typeof performance !== 'undefined' ? performance.now() : 0

type VegaMarkKind = 'bar' | 'line' | 'point'

const VEGA_AGGREGATE_OPTIONS: readonly PerspectiveAggregateOp[] = [
  'avg',
  'sum',
  'count',
  'min',
  'max',
  'distinct count',
]

function isPerspectiveAggregateOp(value: string | null): value is PerspectiveAggregateOp {
  return (
    value === 'count'
    || value === 'avg'
    || value === 'sum'
    || value === 'min'
    || value === 'max'
    || value === 'distinct count'
  )
}

function resolveEffectiveAggregateOp(
  op: PerspectiveAggregateOp,
  col: AnalyticsColumn | undefined,
): PerspectiveAggregateOp {
  if (col === undefined) return 'count'
  if (col.type !== 'number' && (op === 'avg' || op === 'sum')) return 'count'
  if (col.type === 'boolean' && (op === 'min' || op === 'max')) return 'count'
  return op
}

const vegaEncodingChannelSchema = z.object({
  field: z.string().min(1).optional(),
  type: z.enum(['quantitative', 'nominal', 'ordinal', 'temporal']).optional(),
  aggregate: z.enum(['count', 'mean', 'sum', 'min', 'max', 'median']).optional(),
  title: z.string().optional(),
}).strict()

const editableVegaLiteSpecSchema = z.object({
  title: z.string().max(200).optional(),
  description: z.string().max(500).optional(),
  mark: z.enum(['bar', 'line', 'point']),
  encoding: z.object({
    x: vegaEncodingChannelSchema.optional(),
    y: vegaEncodingChannelSchema.optional(),
    color: vegaEncodingChannelSchema.optional(),
  }).strict(),
}).strict()

type EditableVegaLiteSpec = z.infer<typeof editableVegaLiteSpecSchema>

function isVegaMarkKind(value: string | null): value is VegaMarkKind {
  return value === 'bar' || value === 'line' || value === 'point'
}

function inferVegaFieldType(colType: 'string' | 'number' | 'boolean' | 'date' | undefined): 'quantitative' | 'nominal' | 'temporal' {
  if (colType === 'number') return 'quantitative'
  if (colType === 'date') return 'temporal'
  return 'nominal'
}

function buildEditableSpec(
  mark: VegaMarkKind,
  xField: string,
  xType: 'quantitative' | 'nominal' | 'temporal',
  yField: string | undefined,
  yType: 'quantitative' | 'nominal' | 'temporal',
  aggregateOp: PerspectiveAggregateOp,
  colorField: string | undefined,
  title: string,
): EditableVegaLiteSpec {
  const effectiveColor = colorField && colorField !== '__none__' && colorField !== xField ? colorField : undefined
  const effectiveY = yField !== undefined && yField !== xField && yField !== effectiveColor ? yField : undefined
  const isAggregatedMark = mark === 'bar' || mark === 'line'
  const countFieldName = xField === 'row_count' || effectiveColor === 'row_count' ? '__row_count' : 'row_count'

  const yEncoding: z.infer<typeof vegaEncodingChannelSchema> = isAggregatedMark
    ? effectiveY !== undefined
      ? {
          field: effectiveY,
          type: aggregateOp === 'count' || aggregateOp === 'distinct count' || aggregateOp === 'avg' || aggregateOp === 'sum'
            ? 'quantitative'
            : yType,
          title: `${aggregateOp}(${effectiveY})`,
        }
      : {
          field: countFieldName,
          type: 'quantitative',
          title: 'count',
        }
    : effectiveY !== undefined
      ? { field: effectiveY, type: yType }
      : { aggregate: 'count', type: 'quantitative' }

  const encoding: EditableVegaLiteSpec['encoding'] = {
    x: { field: xField, type: xType },
    y: yEncoding,
    ...(effectiveColor !== undefined
      ? { color: { field: effectiveColor, type: 'nominal' } }
      : {}),
  }
  return {
    title,
    mark,
    encoding,
  }
}

function cleanEncodingChannel(
  ch: z.infer<typeof vegaEncodingChannelSchema>,
): {
  field?: string
  type?: 'quantitative' | 'nominal' | 'ordinal' | 'temporal'
  aggregate?: 'count' | 'mean' | 'sum' | 'min' | 'max' | 'median'
  title?: string
} {
  return {
    ...(ch.field !== undefined ? { field: ch.field } : {}),
    ...(ch.type !== undefined ? { type: ch.type } : {}),
    ...(ch.aggregate !== undefined ? { aggregate: ch.aggregate } : {}),
    ...(ch.title !== undefined ? { title: ch.title } : {}),
  }
}

function toTopLevelVegaLiteSpec(
  editable: EditableVegaLiteSpec,
  rows: TabularRow[],
): TopLevelSpec {
  const palette = readChartPalette()
  const textColor = readSemanticCssColor('--muted-foreground')
  const borderColor = readSemanticCssColor('--border')
  const foregroundColor = readSemanticCssColor('--foreground')

  const encoding = {
    ...(editable.encoding.x !== undefined ? { x: cleanEncodingChannel(editable.encoding.x) } : {}),
    ...(editable.encoding.y !== undefined ? { y: cleanEncodingChannel(editable.encoding.y) } : {}),
    ...(editable.encoding.color !== undefined ? { color: cleanEncodingChannel(editable.encoding.color) } : {}),
  }

  return {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    ...(editable.title !== undefined ? { title: editable.title } : {}),
    ...(editable.description !== undefined ? { description: editable.description } : {}),
    width: 'container',
    height: 280,
    data: { values: rows },
    mark: {
      type: editable.mark,
      tooltip: true,
      ...(editable.mark === 'bar' ? { cornerRadiusTopLeft: 3, cornerRadiusTopRight: 3 } : {}),
    },
    encoding,
    config: {
      background: 'transparent',
      range: {
        category: [...palette],
      },
      axis: {
        labelColor: textColor,
        titleColor: foregroundColor,
        gridColor: borderColor,
        domainColor: borderColor,
      },
      legend: {
        labelColor: textColor,
        titleColor: foregroundColor,
      },
      title: {
        color: foregroundColor,
      },
      view: {
        stroke: borderColor,
      },
    },
  }
}

export default function VegaLiteExplorer({
  dataset,
  locale,
  onTelemetry,
  pushedViewSpec,
}: DataExplorerEngineProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const defaults = useMemo(() => pickDefaultFields(dataset.columns), [dataset.columns])

  const [mark, setMark] = useState<VegaMarkKind>('bar')
  const [xField, setXField] = useState<string>(defaults.xField)
  const [yField, setYField] = useState<string>(defaults.yField ?? '__count__')
  const [aggregateOp, setAggregateOp] = useState<PerspectiveAggregateOp>(defaults.yField ? 'avg' : 'count')
  const [colorField, setColorField] = useState<string>(defaults.colorField ?? '__none__')
  const [rows, setRows] = useState<TabularRow[]>([])
  const [schemaCols, setSchemaCols] = useState<readonly string[]>([])
  const [isTruncated, setIsTruncated] = useState(false)
  const [totalRowsEstimate, setTotalRowsEstimate] = useState(0)
  const [loading, setLoading] = useState(false)
  const [queryError, setQueryError] = useState<string | null>(null)
  const [specError, setSpecError] = useState<string | null>(null)
  const [compiledMarkSummary, setCompiledMarkSummary] = useState<string | null>(null)
  const [renderMode, setRenderMode] = useState<'svg' | 'summary-fallback'>('svg')
  const [lastDurationMs, setLastDurationMs] = useState(0)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const embedResultRef = useRef<VegaEmbedResult | null>(null)
  const coldStartReportedRef = useRef(false)
  const onTelemetryRef = useRef(onTelemetry)
  onTelemetryRef.current = onTelemetry

  const effectiveAggregateOp = useMemo<PerspectiveAggregateOp>(() => {
    if (yField === '__count__') return 'count'
    const yCol = dataset.columns.find(c => c.name === yField)
    return resolveEffectiveAggregateOp(aggregateOp, yCol)
  }, [aggregateOp, dataset.columns, yField])

  const generatedEditableSpec = useMemo<EditableVegaLiteSpec>(() => {
    const xCol = dataset.columns.find(c => c.name === xField)
    const yCol = dataset.columns.find(c => c.name === yField)
    return buildEditableSpec(
      mark,
      xField,
      inferVegaFieldType(xCol?.type),
      yField === '__count__' ? undefined : yField,
      inferVegaFieldType(yCol?.type),
      effectiveAggregateOp,
      colorField === '__none__' ? undefined : colorField,
      dataset.title,
    )
  }, [colorField, dataset.columns, dataset.title, effectiveAggregateOp, mark, xField, yField])

  const [activeEditableSpec, setActiveEditableSpec] = useState<EditableVegaLiteSpec>(generatedEditableSpec)
  const [specEditorText, setSpecEditorText] = useState<string>(() => JSON.stringify(generatedEditableSpec, null, 2))

  useEffect(() => {
    const next = pickDefaultFields(dataset.columns)
    const hasCol = (col: string | undefined): col is string =>
      Boolean(col && dataset.columns.some(c => c.name === col))
    if (pushedViewSpec) {
      const nextMark: VegaMarkKind =
        pushedViewSpec.chartType === 'scatter'
          ? 'point'
          : pushedViewSpec.chartType === 'line'
            ? 'line'
            : 'bar'
      setMark(nextMark)
      setXField(hasCol(pushedViewSpec.xField) ? pushedViewSpec.xField : next.xField)
      setYField(hasCol(pushedViewSpec.yField) ? pushedViewSpec.yField : (next.yField ?? '__count__'))
      setAggregateOp(pushedViewSpec.aggregate ?? (next.yField ? 'avg' : 'count'))
      setColorField(hasCol(pushedViewSpec.colorField) ? pushedViewSpec.colorField : (next.colorField ?? '__none__'))
      return
    }
    setXField(next.xField)
    setYField(next.yField ?? '__count__')
    setAggregateOp(next.yField ? 'avg' : 'count')
    setColorField(next.colorField ?? '__none__')
  }, [dataset.columns, dataset.datasetKey, pushedViewSpec])

  useEffect(() => {
    setActiveEditableSpec(generatedEditableSpec)
    setSpecEditorText(JSON.stringify(generatedEditableSpec, null, 2))
    setSpecError(null)
  }, [generatedEditableSpec])

  const fetchRows = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setQueryError(null)
    const started = performance.now()
    try {
      const hasCol = (colName: string): boolean => dataset.columns.some(c => c.name === colName)
      const isAggregatedView = mark === 'bar' || mark === 'line'

      let groupBy: string[] = []
      let columns: string[] = []
      let aggregates: Record<string, PerspectiveAggregateOp> = {}

      if (isAggregatedView && hasCol(xField)) {
        const effectiveColor = colorField !== '__none__' && colorField !== xField && hasCol(colorField)
          ? colorField
          : undefined
        groupBy = effectiveColor !== undefined ? [xField, effectiveColor] : [xField]

        const effectiveY = yField !== '__count__' && yField !== xField && yField !== effectiveColor && hasCol(yField)
          ? yField
          : undefined

        if (effectiveY !== undefined) {
          columns = [...groupBy, effectiveY]
          aggregates = { [effectiveY]: effectiveAggregateOp }
        } else {
          columns = [...groupBy]
          aggregates = { [xField]: 'count' }
        }
      }

      const response = await queryPerspectiveVirtual(
        {
          target: buildDatasetTarget(dataset),
          format: 'columnar-json',
          viewConfig: {
            groupBy,
            splitBy: [],
            columns,
            aggregates,
            filters: [],
            sort: [],
            limit: 500,
            offset: 0,
          },
        },
        signal,
      )
      const nextRows = columnarToRows(response)
      const elapsed = Math.max(0.1, performance.now() - started)
      const coldStartMs = coldStartReportedRef.current
        ? 0
        : Math.max(0.1, performance.now() - MODULE_LOADED_AT)
      coldStartReportedRef.current = true

      setRows(nextRows)
      setSchemaCols(response.schema.map(c => c.name))
      setIsTruncated(response.truncated)
      setTotalRowsEstimate(response.totalRowsEstimate)
      setLastDurationMs(Math.round(response.durationMs || elapsed))

      onTelemetryRef.current({
        engine: 'vegalite',
        datasetKey: dataset.datasetKey,
        coldStartMs: Math.round(coldStartMs * 10) / 10,
        queryLatencyMs: Math.round((response.durationMs > 0 ? response.durationMs : elapsed) * 10) / 10,
        rowCount: nextRows.length,
        heapUsedMb: measureJsHeapMb(),
        transport: 'columnar-json',
        cacheHit: response.cacheHit,
        recordedAt: new Date().toISOString(),
      })
    } catch (err) {
      if (signal?.aborted) return
      setQueryError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [colorField, dataset, effectiveAggregateOp, mark, xField, yField])

  useEffect(() => {
    const controller = new AbortController()
    void fetchRows(controller.signal)
    return () => controller.abort()
  }, [fetchRows])

  useEffect(() => {
    let cancelled = false
    const container = containerRef.current
    const fullSpec = toTopLevelVegaLiteSpec(activeEditableSpec, rows)

    try {
      const compiled = compileVegaLite(fullSpec)
      const dataCount = compiled.spec.data?.length ?? 0
      const markCount = compiled.spec.marks?.length ?? 0
      setCompiledMarkSummary(`Vega-Lite v6 compiled · ${markCount} mark(s) · ${dataCount} data source(s)`)
    } catch (compileErr) {
      setSpecError(compileErr instanceof Error ? compileErr.message : String(compileErr))
      setCompiledMarkSummary(null)
      return
    }

    if (!container) return

    const canMeasureSvg =
      typeof window !== 'undefined'
      && !/jsdom/i.test(navigator.userAgent)
      && typeof SVGElement !== 'undefined'
      && typeof document.createElementNS === 'function'
      && typeof HTMLCanvasElement !== 'undefined'

    if (!canMeasureSvg) {
      setRenderMode('summary-fallback')
      return
    }

    embedResultRef.current?.finalize()
    embedResultRef.current = null

    void vegaEmbed(container, fullSpec, {
      actions: false,
      renderer: 'svg',
    })
      .then(result => {
        if (cancelled) {
          result.finalize()
          return
        }
        embedResultRef.current = result
        setRenderMode('svg')
      })
      .catch(() => {
        if (!cancelled) {
          setRenderMode('summary-fallback')
        }
      })

    return () => {
      cancelled = true
      embedResultRef.current?.finalize()
      embedResultRef.current = null
    }
  }, [activeEditableSpec, rows])

  const handleApplySpec = () => {
    try {
      const parsedJson: unknown = JSON.parse(specEditorText)
      const validated = editableVegaLiteSpecSchema.safeParse(parsedJson)
      if (!validated.success) {
        const msg = validated.error.issues
          .slice(0, 2)
          .map(issue => `${issue.path.join('.') || 'spec'}: ${issue.message}`)
          .join('; ')
        setSpecError(msg)
        return
      }
      // Validate compilation before activating
      compileVegaLite(toTopLevelVegaLiteSpec(validated.data, rows))
      setSpecError(null)
      setActiveEditableSpec(validated.data)
    } catch (err) {
      setSpecError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex flex-col gap-4" data-testid="explorer-engine-vegalite">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <SparklesIcon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {zh ? 'Vega-Lite Grammar of Graphics 声明式渲染器' : 'Vega-Lite Grammar of Graphics Renderer'}
              </CardTitle>
              <Badge variant="outline">vega-embed + vega-lite</Badge>
              {mark === 'point' && isTruncated ? (
                <Badge data-testid="vegalite-sampling-badge" variant="secondary">
                  {zh ? '前 500 行抽样散点' : 'Sampled 500 pts'}
                </Badge>
              ) : null}
              {compiledMarkSummary ? (
                <Badge className="gap-1 font-mono text-[10px]" variant="secondary">
                  <CheckCircle2Icon aria-hidden="true" className="size-3 text-success" />
                  <span>{compiledMarkSummary}</span>
                </Badge>
              ) : null}
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono tabular-nums">
                {rows.length}{totalRowsEstimate > rows.length ? ` / ${totalRowsEstimate.toLocaleString()}` : ''} {zh ? '行' : 'rows'} · {lastDurationMs}ms
              </span>
              <Button
                disabled={loading}
                onClick={() => void fetchRows()}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '刷新数据' : 'Reload'}</span>
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '面向 Agent 友好的声明式图形语法：支持柱状/折线/散点编码快速切换，以及下方 Vega-Lite JSON Spec 实时编辑与编译校验。'
              : 'Agent-friendly Grammar of Graphics renderer with interactive channel mapping and live JSON spec validation.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label={zh ? 'Vega-Lite 图元类型' : 'Vega-Lite mark type'}
              onValueChange={val => {
                if (isVegaMarkKind(val)) setMark(val)
              }}
              value={mark}
            >
              <SegmentedControlItem data-testid="vegalite-mark-bar" value="bar">{zh ? '柱状 Bar' : 'Bar'}</SegmentedControlItem>
              <SegmentedControlItem data-testid="vegalite-mark-line" value="line">{zh ? '折线 Line' : 'Line'}</SegmentedControlItem>
              <SegmentedControlItem data-testid="vegalite-mark-point" value="point">{zh ? '散点 Scatter' : 'Scatter'}</SegmentedControlItem>
            </SegmentedControl>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">X</span>
              <Select onValueChange={v => { if (v) setXField(v) }} value={xField}>
                <SelectTrigger aria-label={zh ? 'X 轴字段' : 'X axis field'} className="h-7 w-36 text-xs">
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
              <span className="text-muted-foreground">Y</span>
              <Select onValueChange={v => { if (v) setYField(v) }} value={yField}>
                <SelectTrigger aria-label={zh ? 'Y 轴字段' : 'Y axis field'} className="h-7 w-36 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__count__">{zh ? '计数 count()' : 'count()'}</SelectItem>
                  {dataset.columns.map(col => (
                    <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {mark !== 'point' && yField !== '__count__' ? (
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">{zh ? '聚合' : 'Agg'}</span>
                <Select
                  onValueChange={v => { if (isPerspectiveAggregateOp(v)) setAggregateOp(v) }}
                  value={effectiveAggregateOp}
                >
                  <SelectTrigger aria-label={zh ? '聚合函数' : 'Aggregate function'} className="h-7 w-28 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {VEGA_AGGREGATE_OPTIONS.map(op => (
                      <SelectItem key={op} value={op}>{op}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">{zh ? '颜色分组' : 'Color'}</span>
              <Select onValueChange={v => { if (v) setColorField(v) }} value={colorField}>
                <SelectTrigger aria-label={zh ? '颜色分组字段' : 'Color grouping field'} className="h-7 w-36 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">{zh ? '（无）' : '(None)'}</SelectItem>
                  {dataset.columns.map(col => (
                    <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {queryError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据加载失败' : 'Dataset Load Error'}</AlertTitle>
              <AlertDescription className="text-xs">{queryError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="rounded-lg border bg-card p-3">
            <div
              className={renderMode === 'svg' ? 'min-h-[280px] w-full' : 'hidden'}
              ref={containerRef}
            />
            {renderMode === 'summary-fallback' ? (
              <div className="flex flex-col gap-3" data-testid="vegalite-spec-summary-fallback">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline">mark: {activeEditableSpec.mark}</Badge>
                  {activeEditableSpec.encoding.x?.field ? (
                    <Badge variant="outline">x: {activeEditableSpec.encoding.x.field}</Badge>
                  ) : null}
                  {activeEditableSpec.encoding.y?.field ? (
                    <Badge variant="outline">y: {activeEditableSpec.encoding.y.field}</Badge>
                  ) : (
                    <Badge variant="outline">y: count()</Badge>
                  )}
                  {activeEditableSpec.encoding.color?.field ? (
                    <Badge variant="outline">color: {activeEditableSpec.encoding.color.field}</Badge>
                  ) : null}
                  <span>
                    {zh ? `已校验 ${rows.length} 行数据（非浏览器 SVG 测量环境展示结构化摘要）` : `Validated ${rows.length} rows (structured spec summary fallback)`}
                  </span>
                </div>
                {rows.length > 0 ? (
                  <div className="overflow-x-auto rounded-md border">
                    <Table className="text-xs">
                      <TableHeader>
                        <TableRow className="bg-muted/40">
                          {schemaCols.slice(0, 6).map(col => (
                            <TableHead className="font-mono text-[11px]" key={col}>{col}</TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {rows.slice(0, 6).map((row, idx) => (
                          <TableRow key={`vl-preview-${idx}`}>
                            {schemaCols.slice(0, 6).map(col => (
                              <TableCell className="font-mono text-[11px] tabular-nums" key={col}>
                                {formatCellDisplay(row[col])}
                              </TableCell>
                            ))}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Live Vega-Lite JSON Spec Editor */}
          <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Code2Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <span>{zh ? 'Vega-Lite JSON Spec 实时编辑与校验' : 'Live Vega-Lite JSON Spec Editor'}</span>
              </div>
              <Button
                data-testid="vegalite-apply-spec-btn"
                onClick={handleApplySpec}
                size="xs"
                type="button"
                variant="secondary"
              >
                <PlayIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '校验并应用 Spec' : 'Validate & Apply'}</span>
              </Button>
            </div>
            <Textarea
              aria-label={zh ? 'Vega-Lite JSON 规格' : 'Vega-Lite JSON specification'}
              className="min-h-36 font-mono text-xs"
              onChange={e => setSpecEditorText(e.currentTarget.value)}
              value={specEditorText}
            />
            {specError ? (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{zh ? 'Vega-Lite Spec 校验失败' : 'Invalid Vega-Lite Spec'}</AlertTitle>
                <AlertDescription className="font-mono text-xs">{specError}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
