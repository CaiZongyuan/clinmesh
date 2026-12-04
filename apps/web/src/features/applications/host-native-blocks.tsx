import type {
  AnalyticalQueryResult,
  AppBlock,
} from '@clinmesh/contracts/applications'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { Popover, PopoverContent, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { useQuery } from '@tanstack/react-query'
import {
  ActivityIcon,
  BookOpenIcon,
  DownloadIcon,
  ExternalLinkIcon,
  InfoIcon,
  MessageSquareIcon,
  SearchIcon,
  ShieldAlertIcon,
  SparklesIcon,
} from 'lucide-react'
import { lazy, Suspense, useMemo, useState } from 'react'
import { LazyOpenUiWidgetRenderer } from '../assistant/index.ts'
import { buildVegaLiteSpec, exportRowsToCsv, triggerLocalDownload } from './app-offline-export.ts'
import { runBatchAnalyticalQueries } from './applications-api.ts'
import { SandboxTsxAppFrame } from './sandbox-tsx-frame.tsx'

const LazyAppChartCanvas = lazy(() => import('./app-chart-canvas.tsx'))

export interface HostNativeBlockContext {
  readonly appId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly locale: 'zh-CN' | 'en-US'
  readonly compiledBundleHtml: string | null
  readonly effectiveAllowedOperations: readonly string[]
  readonly queryResults: Readonly<Record<string, AnalyticalQueryResult>>
  readonly queriesLoading: boolean
  readonly onNavigateWorkspace: (path: string) => void
  readonly onOpenAssistant: (prompt: string) => void
  readonly onReadPlaybook: (playbookId: string) => void
  readonly onSandboxError?: (message: string) => void
}

function formatCellValue(value: unknown, format?: 'number' | 'percent' | 'integer' | 'text'): string {
  if (value === null || value === undefined || value === '') return '暂无记录'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '暂无记录'
    if (format === 'integer') return String(Math.round(value))
    if (format === 'percent') return `${value.toFixed(1)}`
    return Number.isInteger(value) ? String(value) : value.toFixed(2)
  }
  return String(value)
}

function QueryProfileBadge({
  result,
  zh,
}: {
  readonly result: AnalyticalQueryResult | undefined
  readonly zh: boolean
}): React.JSX.Element | null {
  if (!result) return null
  const missingEntries = Object.entries(result.profile.missingCounts)
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button className="h-6 gap-1 px-1.5 text-[11px]" size="xs" type="button" variant="ghost" />
        }
      >
        <InfoIcon aria-hidden="true" className="size-3 text-muted-foreground" />
        <span className="font-mono tabular-nums">
          N={result.profile.sampleSizeN} · {result.profile.durationMs}ms{result.profile.cacheHit ? ' · Cache' : ''}
        </span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-3 text-xs">
        <div className="mb-2 flex items-center justify-between gap-2 font-semibold text-foreground">
          <span>{zh ? '查询剖析与数据血缘（Query Profile & Lineage）' : 'Query Profile & Lineage'}</span>
          <Badge className="font-mono text-[10px]" variant="outline">
            {result.lineage.classification}
          </Badge>
        </div>
        <div className="space-y-1.5 text-[11px] text-muted-foreground">
          <div><strong className="text-foreground">{zh ? '模型：' : 'Model: '}</strong>{result.lineage.model} ({result.lineage.sourceKind})</div>
          <div><strong className="text-foreground">{zh ? '快照：' : 'Snapshot: '}</strong><span className="font-mono">{result.lineage.snapshotId}</span></div>
          <div><strong className="text-foreground">{zh ? '许可：' : 'License: '}</strong>{result.lineage.license}</div>
          <div><strong className="text-foreground">{zh ? '出处：' : 'Attribution: '}</strong>{result.lineage.attribution}</div>
          <div>
            <strong className="text-foreground">{zh ? '扫描合并：' : 'Consolidation: '}</strong>
            {result.profile.consolidatedGroupSize > 1
              ? (zh ? `${result.profile.consolidatedGroupSize} 个查询合并为 1 次物理扫描` : `${result.profile.consolidatedGroupSize} queries merged into 1 scan`)
              : (zh ? '单次物理扫描' : 'Single scan')}
          </div>
          {missingEntries.length > 0 ? (
            <div className="rounded-md border bg-muted/40 p-1.5">
              <div className="font-medium text-foreground">{zh ? '缺失值披露（绝不补零）：' : 'Missingness Disclosure:'}</div>
              <div className="mt-0.5 font-mono text-[10px]">
                {missingEntries.slice(0, 6).map(([k, v]) => `${k}: ${v}`).join(' · ')}
              </div>
            </div>
          ) : null}
          <pre className="max-h-28 overflow-auto rounded-md border bg-muted/40 p-1.5 font-mono text-[10px] whitespace-pre-wrap text-foreground">
            {result.profile.compiledSqlPreview}
          </pre>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function PivotBlockCard({
  block,
  ctx,
}: {
  readonly block: Extract<AppBlock, { type: 'pivot' }>
  readonly ctx: HostNativeBlockContext
}): React.JSX.Element {
  const zh = ctx.locale === 'zh-CN'
  const [rowDim, setRowDim] = useState(block.defaultRowDimension)
  const [colDim, setColDim] = useState(block.defaultColDimension ?? '__none__')
  const [measureId, setMeasureId] = useState(block.defaultMeasure.id)

  const activeMeasure = useMemo(
    () => block.allowedMeasures.find(m => m.id === measureId) ?? block.defaultMeasure,
    [block.allowedMeasures, block.defaultMeasure, measureId],
  )

  const dimensions = useMemo(() => {
    const dims = [rowDim]
    if (colDim !== '__none__' && colDim !== rowDim) dims.push(colDim)
    return dims
  }, [colDim, rowDim])

  const pivotQuery = useQuery({
    queryKey: ['app-pivot', ctx.appId, ctx.workspaceId, ctx.epoch, block.id, block.model, dimensions, activeMeasure],
    queryFn: ({ signal }) => runBatchAnalyticalQueries(
      {
        appId: ctx.appId,
        includeProfile: true,
        queries: [{
          id: `pivot_${block.id}`,
          title: block.title,
          model: block.model,
          dimensions,
          measures: [activeMeasure],
          filters: [],
          orderBy: [{ field: rowDim, direction: 'asc' }],
          limit: 200,
        }],
      },
      signal,
    ),
  })

  const result = pivotQuery.data?.results[`pivot_${block.id}`]
  const matrix = useMemo(() => {
    const rows = result?.rows ?? []
    const rowKeys = [...new Set(rows.map(r => String(r[rowDim] ?? '未记录')))]
    if (colDim === '__none__' || colDim === rowDim) {
      return {
        rowKeys,
        colKeys: [activeMeasure.label],
        getCell: (rk: string) => {
          const hit = rows.find(r => String(r[rowDim] ?? '未记录') === rk)
          return hit ? hit[activeMeasure.id] : null
        },
      }
    }
    const colKeys = [...new Set(rows.map(r => String(r[colDim] ?? '未记录')))].sort()
    const lookup = new Map<string, string | number | boolean | null>()
    for (const r of rows) {
      lookup.set(`${String(r[rowDim] ?? '未记录')}::${String(r[colDim] ?? '未记录')}`, r[activeMeasure.id] ?? null)
    }
    return {
      rowKeys,
      colKeys,
      getCell: (rk: string, ck: string) => lookup.get(`${rk}::${ck}`) ?? null,
    }
  }, [activeMeasure.id, activeMeasure.label, colDim, result?.rows, rowDim])

  return (
    <Card data-cm-app-block={block.id}>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="text-sm">{block.title}</CardTitle>
            {block.description ? <CardDescription className="text-xs">{block.description}</CardDescription> : null}
          </div>
          <QueryProfileBadge result={result} zh={zh} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">{zh ? '行维度' : 'Rows'}</span>
            <Select onValueChange={(v) => { if (v) setRowDim(v) }} value={rowDim}>
              <SelectTrigger className="h-7 w-40 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {block.allowedDimensions.map(dim => (
                  <SelectItem key={dim} value={dim}>{dim}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">{zh ? '列维度' : 'Columns'}</span>
            <Select onValueChange={(v) => { if (v) setColDim(v) }} value={colDim}>
              <SelectTrigger className="h-7 w-40 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">{zh ? '（不拆列）' : '(None)'}</SelectItem>
                {block.allowedDimensions.map(dim => (
                  <SelectItem key={dim} value={dim}>{dim}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">{zh ? '聚合指标' : 'Measure'}</span>
            <Select onValueChange={(v) => { if (v) setMeasureId(v) }} value={measureId}>
              <SelectTrigger className="h-7 w-44 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {block.allowedMeasures.map(m => (
                  <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {pivotQuery.isLoading ? (
          <div className="py-6 text-center text-xs text-muted-foreground">
            {zh ? '正在下推 DuckDB SQL 执行交叉透视…' : 'Running DuckDB pushdown pivot…'}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table className="text-xs">
              <TableHeader>
                <TableRow className="bg-muted/40 hover:bg-muted/40">
                  <TableHead className="font-semibold">{rowDim}</TableHead>
                  {matrix.colKeys.map(ck => (
                    <TableHead className="text-right font-semibold" key={ck}>{ck}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {matrix.rowKeys.length === 0 ? (
                  <TableRow>
                    <TableCell className="py-6 text-center text-muted-foreground" colSpan={matrix.colKeys.length + 1}>
                      {zh ? '暂无记录' : 'No records'}
                    </TableCell>
                  </TableRow>
                ) : matrix.rowKeys.map(rk => (
                  <TableRow key={rk}>
                    <TableCell className="font-medium text-foreground">{rk}</TableCell>
                    {matrix.colKeys.map(ck => (
                      <TableCell className="text-right font-mono tabular-nums" key={ck}>
                        {formatCellValue(matrix.getCell(rk, ck))}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function DataTableBlockCard({
  block,
  ctx,
}: {
  readonly block: Extract<AppBlock, { type: 'data-table' }>
  readonly ctx: HostNativeBlockContext
}): React.JSX.Element {
  const zh = ctx.locale === 'zh-CN'
  const [search, setSearch] = useState('')
  const result = ctx.queryResults[block.queryId]
  const rows = result?.rows ?? []

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(r => block.columns.some(c => String(r[c.key] ?? '').toLowerCase().includes(q)))
  }, [block.columns, rows, search])

  return (
    <Card data-cm-app-block={block.id}>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-sm">{block.title}</CardTitle>
            {block.description ? <CardDescription className="text-xs">{block.description}</CardDescription> : null}
          </div>
          <div className="flex items-center gap-1.5">
            <QueryProfileBadge result={result} zh={zh} />
            <Button
              className="h-6 gap-1 px-2 text-[11px]"
              disabled={filtered.length === 0}
              onClick={() => exportRowsToCsv(`${block.id}.csv`, block.columns, filtered)}
              size="xs"
              type="button"
              variant="outline"
            >
              <DownloadIcon aria-hidden="true" className="size-3" />
              <span>CSV</span>
            </Button>
          </div>
        </div>
        {block.searchable ? (
          <div className="relative mt-2 max-w-xs">
            <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={zh ? '筛选表格记录' : 'Filter table rows'}
              className="h-7 pl-8 text-xs"
              onChange={e => setSearch(e.target.value)}
              placeholder={zh ? '按关键词快速筛选…' : 'Filter rows…'}
              value={search}
            />
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        <div className="max-h-96 overflow-auto rounded-lg border">
          <Table className="text-xs">
            <TableHeader>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                {block.columns.map(col => (
                  <TableHead
                    className={col.numeric || col.align === 'right' ? 'text-right font-semibold' : col.align === 'center' ? 'text-center font-semibold' : 'font-semibold'}
                    key={col.key}
                  >
                    {col.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {ctx.queriesLoading && rows.length === 0 ? (
                <TableRow>
                  <TableCell className="py-6 text-center text-muted-foreground" colSpan={block.columns.length}>
                    {zh ? '正在执行语义查询…' : 'Executing semantic query…'}
                  </TableCell>
                </TableRow>
              ) : filtered.length === 0 ? (
                <TableRow>
                  <TableCell className="py-6 text-center text-muted-foreground" colSpan={block.columns.length}>
                    {block.emptyText ?? (zh ? '暂无记录' : 'No records')}
                  </TableCell>
                </TableRow>
              ) : filtered.map((row, idx) => (
                <TableRow key={idx}>
                  {block.columns.map(col => {
                    const raw = row[col.key]
                    const isNullish = raw === null || raw === undefined || raw === ''
                    return (
                      <TableCell
                        className={col.numeric || col.align === 'right' ? 'text-right font-mono tabular-nums' : col.align === 'center' ? 'text-center' : ''}
                        key={col.key}
                      >
                        <span className={isNullish ? 'text-muted-foreground italic' : 'text-foreground'}>
                          {formatCellValue(raw)}
                        </span>
                      </TableCell>
                    )
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}

export function HostNativeAppBlock({
  block,
  ctx,
}: {
  readonly block: AppBlock
  readonly ctx: HostNativeBlockContext
}): React.JSX.Element {
  const zh = ctx.locale === 'zh-CN'

  switch (block.type) {
    case 'kpi-grid': {
      const result = ctx.queryResults[block.queryId]
      const firstRow = result?.rows[0]
      const toneTextClass = {
        default: 'text-foreground',
        info: 'text-info',
        success: 'text-success',
        warning: 'text-warning',
        danger: 'text-destructive',
      } as const
      return (
        <section className="space-y-2.5" data-cm-app-block={block.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {block.title ? <h3 className="text-sm font-semibold text-foreground">{block.title}</h3> : <span />}
            <QueryProfileBadge result={result} zh={zh} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {block.items.map(item => (
              <Card className="bg-card" key={`${item.label}-${item.field}`}>
                <CardContent className="p-3.5">
                  <div className="text-xs text-muted-foreground">{item.label}</div>
                  <div className="mt-1.5 flex items-baseline gap-1.5">
                    <span className={`text-2xl font-bold tabular-nums ${toneTextClass[item.tone ?? 'default']}`}>
                      {ctx.queriesLoading && !firstRow ? '…' : formatCellValue(firstRow?.[item.field], item.format)}
                    </span>
                    {item.unit ? <span className="text-xs text-muted-foreground">{item.unit}</span> : null}
                  </div>
                  {item.targetHint ? (
                    <div className="mt-1 text-[11px] text-muted-foreground">{item.targetHint}</div>
                  ) : null}
                </CardContent>
              </Card>
            ))}
          </div>
        </section>
      )
    }

    case 'chart': {
      const result = ctx.queryResults[block.queryId]
      const rows = result?.rows ?? []
      const labels = rows.map(r => String(r[block.xField] ?? '未记录'))
      const series = block.series.map(s => ({
        label: s.label,
        unit: s.unit,
        values: rows.map((r) => {
          const v = r[s.field]
          return typeof v === 'number' && Number.isFinite(v) ? v : null
        }),
      }))
      const handleExportVegaLite = () => {
        const primary = block.series[0]
        if (!primary) return
        const spec = buildVegaLiteSpec({
          title: block.title,
          kind: block.kind,
          xField: block.xField,
          yField: primary.field,
          yLabel: primary.unit ? `${primary.label} (${primary.unit})` : primary.label,
          rows,
        })
        triggerLocalDownload(`${block.id}.vl.json`, JSON.stringify(spec, null, 2), 'application/json;charset=utf-8')
      }
      return (
        <Card data-cm-app-block={block.id}>
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <CardTitle className="text-sm">{block.title}</CardTitle>
                {block.description ? <CardDescription className="text-xs">{block.description}</CardDescription> : null}
              </div>
              <div className="flex items-center gap-1">
                <QueryProfileBadge result={result} zh={zh} />
                <Button
                  className="h-6 gap-1 px-2 text-[11px]"
                  disabled={rows.length === 0}
                  onClick={handleExportVegaLite}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <DownloadIcon aria-hidden="true" className="size-3" />
                  <span>Vega-Lite</span>
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {ctx.queriesLoading && rows.length === 0 ? (
              <div className="flex h-60 items-center justify-center text-xs text-muted-foreground">
                {zh ? '正在加载图表数据…' : 'Loading chart data…'}
              </div>
            ) : rows.length === 0 ? (
              <div className="flex h-44 items-center justify-center text-xs text-muted-foreground">
                {zh ? '当前筛选条件下暂无可视化数据' : 'No data available for chart'}
              </div>
            ) : (
              <Suspense
                fallback={
                  <div className="flex h-60 items-center justify-center text-xs text-muted-foreground">
                    {zh ? '正在按需加载图表组件…' : 'Loading chart renderer…'}
                  </div>
                }
              >
                <LazyAppChartCanvas
                  kind={block.kind}
                  labels={labels}
                  referenceLines={block.referenceLines}
                  series={series}
                  yUnit={block.yUnit}
                />
              </Suspense>
            )}
          </CardContent>
        </Card>
      )
    }

    case 'data-table':
      return <DataTableBlockCard block={block} ctx={ctx} />

    case 'pivot':
      return <PivotBlockCard block={block} ctx={ctx} />

    case 'openui':
      return (
        <Card data-cm-app-block={block.id} data-cm-app-openui-block="true">
          <CardHeader className="flex flex-row items-center justify-between gap-2 border-b bg-muted/30 py-2.5">
            <div className="flex items-center gap-2">
              <SparklesIcon aria-hidden="true" className="size-4 text-primary" />
              <CardTitle className="text-sm">{block.title}</CardTitle>
              <Badge className="text-[10px]" variant="outline">{zh ? '智能视图' : 'Intelligence UI'}</Badge>
            </div>
            {block.pinnedFromSessionId ? (
              <Badge className="text-[10px]" variant="secondary">
                {zh ? '来自聊天钉选' : 'Pinned from Chat'}
              </Badge>
            ) : null}
          </CardHeader>
          <CardContent className="p-0">
            <Suspense
              fallback={
                <div className="p-4 text-xs text-muted-foreground">
                  {zh ? '正在按需加载智能视图引擎…' : 'Loading Intelligence UI renderer…'}
                </div>
              }
            >
              <LazyOpenUiWidgetRenderer
                callId={`app-${ctx.appId}-${block.id}`}
                isStreaming={false}
                libraryVersion={block.libraryVersion}
                program={block.program}
                sessionId={`app-host-${ctx.appId}`}
                sources={block.sources}
                title={block.title}
                zh={zh}
              />
            </Suspense>
          </CardContent>
        </Card>
      )

    case 'markdown':
      return (
        <Alert
          className={block.tone === 'warning' ? 'border-warning/40 bg-warning/10' : 'bg-card'}
          data-cm-app-block={block.id}
        >
          <ActivityIcon aria-hidden="true" className="size-4 text-primary" />
          {block.title ? <AlertTitle className="text-sm font-semibold">{block.title}</AlertTitle> : null}
          <AlertDescription className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-foreground">
            {block.content}
          </AlertDescription>
        </Alert>
      )

    case 'action-bar':
      return (
        <Card data-cm-app-block={block.id}>
          {block.title ? (
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">{block.title}</CardTitle>
            </CardHeader>
          ) : null}
          <CardContent className={block.title ? 'flex flex-wrap gap-2' : 'flex flex-wrap gap-2 pt-4'}>
            {block.actions.map((action) => {
              const isOperationAllowed = action.kind !== 'his-operation'
                || ctx.effectiveAllowedOperations.includes(action.target)
              return (
                <Button
                  disabled={!isOperationAllowed}
                  key={action.id}
                  onClick={() => {
                    if (action.kind === 'navigate-workspace') {
                      ctx.onNavigateWorkspace(action.target)
                    } else if (action.kind === 'open-assistant') {
                      ctx.onOpenAssistant(action.prompt ?? `请基于应用 ${ctx.appId} 的当前分析内容协助处理：${action.label}`)
                    } else if (action.kind === 'read-playbook') {
                      ctx.onReadPlaybook(action.target)
                    } else if (action.kind === 'his-operation') {
                      ctx.onOpenAssistant(`请在合规审批流中协助执行白名单操作 ${action.target}（${action.label}）。`)
                    }
                  }}
                  size="sm"
                  type="button"
                  variant={action.variant ?? 'default'}
                >
                  {action.kind === 'read-playbook' ? (
                    <BookOpenIcon aria-hidden="true" className="size-3.5" />
                  ) : action.kind === 'open-assistant' ? (
                    <MessageSquareIcon aria-hidden="true" className="size-3.5" />
                  ) : action.kind === 'his-operation' ? (
                    <ShieldAlertIcon aria-hidden="true" className="size-3.5" />
                  ) : (
                    <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                  )}
                  <span>{action.label}</span>
                </Button>
              )
            })}
          </CardContent>
        </Card>
      )

    case 'sandbox-tsx':
      return (
        <SandboxTsxAppFrame
          appId={ctx.appId}
          bundleHtml={ctx.compiledBundleHtml}
          epoch={ctx.epoch}
          locale={ctx.locale}
          minHeightPx={block.minHeightPx}
          onNavigateWorkspace={ctx.onNavigateWorkspace}
          onOpenAssistant={ctx.onOpenAssistant}
          onReadPlaybook={ctx.onReadPlaybook}
          onRuntimeError={ctx.onSandboxError}
          roleCode={ctx.roleCode}
          title={block.title}
          workspaceId={ctx.workspaceId}
        />
      )
  }
}
