import type {
  AnalyticsDatasetDescriptor,
  AnalyticsEngineKind,
  ExplorerGeneratedViewSpec,
} from '@clinmesh/contracts/analytics'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleAlertIcon, DatabaseIcon, FlaskConicalIcon, RefreshCwIcon, ZapIcon } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  dataStudioQueryKeys,
  listAnalyticsDatasets,
  materializeSyntheticBenchmarkTable,
  profileAnalyticsDataset,
} from './api.ts'
import { ExplorerComparisonPanel } from './explorer-comparison-panel.tsx'
import { TableOneCard } from './table-one-card.tsx'
import type { ExplorerTelemetrySample } from './types.ts'

// Strictly lazy-loaded Explorer Engine Adapters — ZERO static imports of Vega, Perspective, or Mosaic
const LazyChartJsExplorer = lazy(() => import('./explorers/chartjs/ChartJsExplorer.tsx'))
const LazyVegaLiteExplorer = lazy(() => import('./explorers/vegalite/VegaLiteExplorer.tsx'))
const LazyPerspectiveExplorer = lazy(() => import('./explorers/perspective/PerspectiveExplorer.tsx'))
const LazyMosaicExplorer = lazy(() => import('./explorers/mosaic/MosaicExplorer.tsx'))

type BenchmarkRowCount = 10_000 | 100_000 | 1_000_000

function parseBenchmarkRowCount(value: string): BenchmarkRowCount | null {
  if (value === '10000') return 10_000
  if (value === '100000') return 100_000
  if (value === '1000000') return 1_000_000
  return null
}

function benchmarkRowCountLabel(rowCount: BenchmarkRowCount, zh: boolean): string {
  if (rowCount === 10_000) return zh ? '1 万行' : '10k'
  if (rowCount === 1_000_000) return zh ? '100 万行' : '1M'
  return zh ? '10 万行' : '100k'
}

function benchmarkVersionForRowCount(rowCount: BenchmarkRowCount): string {
  if (rowCount === 10_000) return '10k'
  if (rowCount === 1_000_000) return '1m'
  return '1.0.0'
}

function isAnalyticsEngineKind(value: string | null): value is AnalyticsEngineKind {
  return value === 'chartjs' || value === 'vegalite' || value === 'perspective' || value === 'mosaic'
}

function natureBadgeVariant(nature: AnalyticsDatasetDescriptor['nature']): 'default' | 'secondary' | 'outline' {
  if (nature === 'observed') return 'default'
  if (nature === 'reference') return 'secondary'
  return 'outline'
}

export function ExplorerTab({
  advancedMode = false,
  initialDatasetKey,
  initialEngine,
  initialViewSpec,
  locale,
  onConsumeHandoff,
  onSelectDatasetKey,
  session,
}: {
  readonly advancedMode?: boolean | undefined
  readonly initialDatasetKey?: string | undefined
  readonly initialEngine?: AnalyticsEngineKind | undefined
  readonly initialViewSpec?: ExplorerGeneratedViewSpec | null | undefined
  readonly locale: WorkspaceLocale
  readonly onConsumeHandoff?: (() => void) | undefined
  readonly onSelectDatasetKey?: ((datasetKey: string) => void) | undefined
  readonly session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const queryClient = useQueryClient()
  const reportSpaceView = useSpaceNavigationStore(s => s.reportSpaceView)

  const [activeEngine, setActiveEngine] = useState<AnalyticsEngineKind>(initialEngine ?? 'chartjs')
  const [selectedDatasetKey, setSelectedDatasetKey] = useState<string | undefined>(initialDatasetKey)
  const [pushedViewSpec, setPushedViewSpec] = useState<ExplorerGeneratedViewSpec | null>(initialViewSpec ?? null)
  const [benchmarkRowCount, setBenchmarkRowCount] = useState<BenchmarkRowCount>(100_000)
  const [telemetrySamples, setTelemetrySamples] = useState<ExplorerTelemetrySample[]>([])

  const datasetsQuery = useQuery({
    queryKey: dataStudioQueryKeys.analyticsDatasets(session.actor.workspaceId, session.actor.epoch),
    queryFn: ({ signal }) => listAnalyticsDatasets(signal),
  })

  const datasets = datasetsQuery.data?.datasets ?? []

  useEffect(() => {
    if (initialDatasetKey !== undefined) {
      setSelectedDatasetKey(initialDatasetKey)
    }
  }, [initialDatasetKey])

  useEffect(() => {
    if (!initialEngine && !initialViewSpec) return
    if (initialEngine) {
      setActiveEngine(initialEngine)
    } else if (initialViewSpec?.engine) {
      setActiveEngine(initialViewSpec.engine)
    }
    if (initialViewSpec) {
      setPushedViewSpec(initialViewSpec)
    }
    onConsumeHandoff?.()
  }, [initialEngine, initialViewSpec, onConsumeHandoff])

  const activeDataset = useMemo<AnalyticsDatasetDescriptor | undefined>(() => {
    if (selectedDatasetKey !== undefined) {
      const exact = datasets.find(
        d => d.datasetKey === selectedDatasetKey || d.assetId === selectedDatasetKey || d.modelId === selectedDatasetKey,
      )
      if (exact) return exact
    }
    return (
      datasets.find(d => d.nature === 'observed' && (d.rowCountEstimate ?? 0) > 0)
      ?? datasets.find(d => (d.rowCountEstimate ?? 0) > 0)
      ?? datasets[0]
    )
  }, [datasets, selectedDatasetKey])

  useEffect(() => {
    reportSpaceView('data', {
      entities: {
        explorerEngine: activeEngine,
        datasetKey: activeDataset?.datasetKey ?? selectedDatasetKey ?? null,
      },
    })
  }, [activeDataset?.datasetKey, activeEngine, reportSpaceView, selectedDatasetKey])

  const activeProfileQuery = useQuery({
    enabled: activeDataset !== undefined,
    queryKey: dataStudioQueryKeys.analyticsProfile(activeDataset?.datasetKey ?? 'none'),
    queryFn: ({ signal }) => profileAnalyticsDataset(activeDataset!.datasetKey, undefined, signal),
    retry: false,
  })

  const benchmarkMutation = useMutation({
    mutationFn: (rowCount: BenchmarkRowCount) =>
      materializeSyntheticBenchmarkTable({
        rowCount,
        assetId: 'synthetic-benchmark-explorer',
        version: benchmarkVersionForRowCount(rowCount),
        seed: 42,
      }),
    onSuccess: async res => {
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.analyticsDatasets(session.actor.workspaceId, session.actor.epoch),
      })
      setSelectedDatasetKey(`${res.assetId}@${res.version}`)
    },
  })

  const handleTelemetry = useCallback((sample: ExplorerTelemetrySample) => {
    setTelemetrySamples(prev => [...prev.slice(-39), sample])
  }, [])

  const engineFallback = (
    <Card>
      <CardContent className="flex flex-col gap-3 py-8">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-56 w-full" />
      </CardContent>
    </Card>
  )

  return (
    <div className="flex flex-col gap-4" data-testid="data-studio-explorer-tab">
      {/* Control Strip: Dataset Picker + Benchmark Generator + Engine Switcher */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <DatabaseIcon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {advancedMode
                  ? (zh ? '多引擎数据探索对比工作台（React.lazy 按需拆包）' : 'Multi-Engine Explorer Comparison Workbench')
                  : (zh ? '临床队列交互探索与 Table 1 基线分析' : 'Clinical Cohort Explorer & Table 1')}
              </CardTitle>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={datasetsQuery.isFetching}
                onClick={() => void datasetsQuery.refetch()}
                size="xs"
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '刷新数据集' : 'Refresh'}</span>
              </Button>
              {isAdmin ? (
                <div className="flex items-center gap-1.5">
                  <Select
                    disabled={benchmarkMutation.isPending}
                    onValueChange={v => {
                      if (!v) return
                      const parsed = parseBenchmarkRowCount(v)
                      if (parsed !== null) setBenchmarkRowCount(parsed)
                    }}
                    value={String(benchmarkRowCount)}
                  >
                    <SelectTrigger
                      aria-label={zh ? '合成基准表行数规模' : 'Synthetic benchmark row count'}
                      className="h-7 w-24 text-xs"
                      data-testid="benchmark-row-count-select"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="10000">10k</SelectItem>
                      <SelectItem value="100000">100k</SelectItem>
                      <SelectItem value="1000000">1M</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button
                    data-agent-confirm=""
                    data-testid="generate-synthetic-benchmark-btn"
                    disabled={benchmarkMutation.isPending}
                    onClick={() => benchmarkMutation.mutate(benchmarkRowCount)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <ZapIcon aria-hidden="true" className="size-3.5 text-warning" />
                    <span>
                      {benchmarkMutation.isPending
                        ? (zh
                            ? `正在生成 ${benchmarkRowCountLabel(benchmarkRowCount, true)}基准表…`
                            : `Generating ${benchmarkRowCountLabel(benchmarkRowCount, false)} table…`)
                        : (zh
                            ? `生成 ${benchmarkRowCountLabel(benchmarkRowCount, true)}合成基准表`
                            : `Generate ${benchmarkRowCountLabel(benchmarkRowCount, false)} Benchmark`)}
                    </span>
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
          <CardDescription className="text-xs">
            {advancedMode
              ? (zh
                  ? '四个探索引擎（Chart.js / Vega-Lite / Perspective / Mosaic DuckDB）共享统一 /api/analytics/v1/* 服务端网关，支持真实观测队列、Catalog Parquet/CSV 资产与大表基准压测。'
                  : 'All four lazy-loaded engines share /api/analytics/v1/* across semantic models, Catalog Parquet/CSV assets, and synthetic benchmarks.')
              : (zh
                  ? '选择数据集后即可自动生成 Table 1 临床基线表，并按需切换分组对比图、分布散点图、多维透视表或联动钻取视图。'
                  : 'Inspect auto-generated Table 1 baseline characteristics and explore distributions across charts and pivot views.')}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {zh ? '目标数据集' : 'Dataset'}
              </span>
              <Select
                onValueChange={v => {
                  if (v) {
                    setSelectedDatasetKey(v)
                    onSelectDatasetKey?.(v)
                  }
                }}
                value={activeDataset?.datasetKey ?? ''}
              >
                <SelectTrigger
                  aria-label={zh ? '选择目标数据集' : 'Select target dataset'}
                  className="h-8 w-72 text-xs"
                  data-testid="explorer-dataset-select"
                >
                  <SelectValue placeholder={zh ? '选择可探索数据集…' : 'Select dataset…'} />
                </SelectTrigger>
                <SelectContent>
                  {datasets.map(ds => (
                    <SelectItem key={ds.datasetKey} value={ds.datasetKey}>
                      {ds.title} ({ds.nature})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {activeDataset ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={natureBadgeVariant(activeDataset.nature)}>
                    {activeDataset.nature}
                  </Badge>
                  <Badge className="font-mono text-[10px]" variant="outline">
                    {activeDataset.classification}
                  </Badge>
                  {activeDataset.rowCountEstimate !== undefined ? (
                    <Badge className="font-mono text-[10px]" variant="secondary">
                      ~{activeDataset.rowCountEstimate.toLocaleString()} {zh ? '行' : 'rows'}
                    </Badge>
                  ) : null}
                </div>
              ) : null}
            </div>

            <SegmentedControl
              aria-label={zh ? '探索视图切换' : 'Explorer view selector'}
              data-testid="explorer-engine-switcher"
              onValueChange={val => {
                if (isAnalyticsEngineKind(val)) setActiveEngine(val)
              }}
              value={activeEngine}
            >
              <SegmentedControlItem data-testid="explorer-engine-tab-chartjs" value="chartjs">
                {advancedMode ? (zh ? 'Chart.js 基线' : 'Chart.js') : (zh ? '分组对比图' : 'Bar / Line')}
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="explorer-engine-tab-vegalite" value="vegalite">
                {advancedMode ? 'Vega-Lite' : (zh ? '分布与散点' : 'Distributions')}
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="explorer-engine-tab-perspective" value="perspective">
                {advancedMode ? 'Perspective' : (zh ? '多维透视表' : 'Pivot Table')}
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="explorer-engine-tab-mosaic" value="mosaic">
                {advancedMode ? 'Mosaic' : (zh ? '高维联动钻取' : 'Cross-Filter')}
              </SegmentedControlItem>
            </SegmentedControl>
          </div>

          {benchmarkMutation.isSuccess ? (
            <Alert data-testid="synthetic-benchmark-success">
              <FlaskConicalIcon aria-hidden="true" />
              <AlertTitle>{zh ? '合成基准表已就绪' : 'Synthetic Benchmark Table Ready'}</AlertTitle>
              <AlertDescription className="font-mono text-xs">
                {benchmarkMutation.data.assetId}@{benchmarkMutation.data.version} ·{' '}
                {benchmarkMutation.data.rowCount.toLocaleString()} rows ·{' '}
                {(benchmarkMutation.data.byteLength / 1024).toFixed(1)} KiB ·{' '}
                SHA-256: {benchmarkMutation.data.sha256.slice(0, 12)}… ·{' '}
                {Math.round(benchmarkMutation.data.durationMs)}ms
                {benchmarkMutation.data.cached ? ' (cached)' : ''}
              </AlertDescription>
            </Alert>
          ) : null}

          {benchmarkMutation.isError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '合成基准表生成失败' : 'Benchmark Generation Failed'}</AlertTitle>
              <AlertDescription className="text-xs">
                {benchmarkMutation.error instanceof Error ? benchmarkMutation.error.message : String(benchmarkMutation.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {datasetsQuery.isError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据集目录加载失败' : 'Failed to Load Explorable Datasets'}</AlertTitle>
              <AlertDescription className="text-xs">
                {datasetsQuery.error instanceof Error ? datasetsQuery.error.message : String(datasetsQuery.error)}
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      {pushedViewSpec ? (
        <Alert data-testid="explorer-pushed-view-banner">
          <FlaskConicalIcon aria-hidden="true" />
          <AlertTitle className="flex items-center justify-between gap-2">
            <span>
              {zh ? '智能体已推送探索视图：' : 'Agent pushed explorer view: '}
              {pushedViewSpec.title}
            </span>
            <Button
              onClick={() => setPushedViewSpec(null)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {zh ? '关闭提示' : 'Dismiss'}
            </Button>
          </AlertTitle>
          <AlertDescription className="text-xs">
            <span>{pushedViewSpec.rationale}</span>
            <span className="ml-2 font-mono text-[11px] text-muted-foreground">
              [{pushedViewSpec.engine} · {pushedViewSpec.datasetKey}]
            </span>
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Active Lazy-Loaded Engine */}
      {datasetsQuery.isLoading ? (
        engineFallback
      ) : activeDataset === undefined ? (
        <Alert>
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '暂无可探索数据集' : 'No Explorable Datasets'}</AlertTitle>
          <AlertDescription className="text-xs">
            {zh
              ? '请先在「数据源接入」同步数据资产，或由管理员一键生成 10 万行合成基准表。'
              : 'Sync a dataset in Sources or generate the 100k synthetic benchmark table.'}
          </AlertDescription>
        </Alert>
      ) : (
        <Suspense fallback={engineFallback}>
          {activeEngine === 'chartjs' ? (
            <LazyChartJsExplorer
              dataset={activeDataset}
              key={activeDataset.datasetKey}
              locale={locale}
              onTelemetry={handleTelemetry}
              pushedViewSpec={
                pushedViewSpec?.engine === 'chartjs' && pushedViewSpec.datasetKey === activeDataset.datasetKey
                  ? pushedViewSpec
                  : null
              }
            />
          ) : activeEngine === 'vegalite' ? (
            <LazyVegaLiteExplorer
              dataset={activeDataset}
              key={activeDataset.datasetKey}
              locale={locale}
              onTelemetry={handleTelemetry}
              pushedViewSpec={
                pushedViewSpec?.engine === 'vegalite' && pushedViewSpec.datasetKey === activeDataset.datasetKey
                  ? pushedViewSpec
                  : null
              }
            />
          ) : activeEngine === 'perspective' ? (
            <LazyPerspectiveExplorer
              dataset={activeDataset}
              key={activeDataset.datasetKey}
              locale={locale}
              onTelemetry={handleTelemetry}
              pushedViewSpec={
                pushedViewSpec?.engine === 'perspective' && pushedViewSpec.datasetKey === activeDataset.datasetKey
                  ? pushedViewSpec
                  : null
              }
            />
          ) : (
            <LazyMosaicExplorer
              dataset={activeDataset}
              key={activeDataset.datasetKey}
              locale={locale}
              onTelemetry={handleTelemetry}
              pushedViewSpec={
                pushedViewSpec?.engine === 'mosaic' && pushedViewSpec.datasetKey === activeDataset.datasetKey
                  ? pushedViewSpec
                  : null
              }
            />
          )}
        </Suspense>
      )}

      {/* Auto-Computed Clinical Table 1 Baseline Summary */}
      {activeDataset ? (
        <TableOneCard
          dataset={activeDataset}
          locale={locale}
          profile={activeProfileQuery.data}
        />
      ) : null}

      {/* Built-In Side-by-Side Comparison Telemetry Panel (collapsed cleanly in Clinical Mode, expanded in Advanced Mode) */}
      <details
        className="rounded-lg border border-border bg-card/60 px-3 py-2"
        open={advancedMode}
      >
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground select-none">
          {zh
            ? `引擎查询延迟与对比遥测（已记录 ${telemetrySamples.length} 条采样 · 科研高级视图）`
            : `Engine Telemetry & Benchmark Comparison (${telemetrySamples.length} samples)`}
        </summary>
        <div className="pt-3">
          <ExplorerComparisonPanel
            activeEngine={activeEngine}
            locale={locale}
            onClearSamples={() => setTelemetrySamples([])}
            onSelectEngine={setActiveEngine}
            samples={telemetrySamples}
          />
        </div>
      </details>
    </div>
  )
}
