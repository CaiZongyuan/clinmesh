import type { AnalyticsDatasetDescriptor, AnalyticsEngineKind } from '@clinmesh/contracts/analytics'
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
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  dataStudioQueryKeys,
  listAnalyticsDatasets,
  materializeSyntheticBenchmarkTable,
} from './api.ts'
import { ExplorerComparisonPanel } from './explorer-comparison-panel.tsx'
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
  initialDatasetKey,
  locale,
  session,
}: {
  readonly initialDatasetKey?: string | undefined
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const queryClient = useQueryClient()

  const [activeEngine, setActiveEngine] = useState<AnalyticsEngineKind>('chartjs')
  const [selectedDatasetKey, setSelectedDatasetKey] = useState<string | undefined>(initialDatasetKey)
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

  const activeDataset = useMemo<AnalyticsDatasetDescriptor | undefined>(() => {
    if (selectedDatasetKey !== undefined) {
      const exact = datasets.find(
        d => d.datasetKey === selectedDatasetKey || d.assetId === selectedDatasetKey || d.modelId === selectedDatasetKey,
      )
      if (exact) return exact
    }
    return datasets[0]
  }, [datasets, selectedDatasetKey])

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
                {zh ? '多引擎数据探索对比工作台（React.lazy 按需拆包）' : 'Multi-Engine Explorer Comparison Workbench'}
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
            {zh
              ? '四个探索引擎（Chart.js 基线 / Vega-Lite / Perspective / Mosaic）共享统一 /api/analytics/v1/* 服务端网关，支持真实公开模型、Catalog Parquet/CSV 资产及 10 万行合成压测表。'
              : 'All four lazy-loaded engines share /api/analytics/v1/* across semantic models, Catalog Parquet/CSV assets, and synthetic 100k benchmark tables.'}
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
                  if (v) setSelectedDatasetKey(v)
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
              aria-label={zh ? '探索引擎切换' : 'Explorer engine selector'}
              data-testid="explorer-engine-switcher"
              onValueChange={val => {
                if (isAnalyticsEngineKind(val)) setActiveEngine(val)
              }}
              value={activeEngine}
            >
              <SegmentedControlItem data-testid="explorer-engine-tab-chartjs" value="chartjs">
                {zh ? 'Chart.js 基线' : 'Chart.js'}
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="explorer-engine-tab-vegalite" value="vegalite">
                Vega-Lite
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="explorer-engine-tab-perspective" value="perspective">
                Perspective
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="explorer-engine-tab-mosaic" value="mosaic">
                Mosaic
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
            />
          ) : activeEngine === 'vegalite' ? (
            <LazyVegaLiteExplorer
              dataset={activeDataset}
              key={activeDataset.datasetKey}
              locale={locale}
              onTelemetry={handleTelemetry}
            />
          ) : activeEngine === 'perspective' ? (
            <LazyPerspectiveExplorer
              dataset={activeDataset}
              key={activeDataset.datasetKey}
              locale={locale}
              onTelemetry={handleTelemetry}
            />
          ) : (
            <LazyMosaicExplorer
              dataset={activeDataset}
              key={activeDataset.datasetKey}
              locale={locale}
              onTelemetry={handleTelemetry}
            />
          )}
        </Suspense>
      )}

      {/* Built-In Side-by-Side Comparison Telemetry Panel */}
      <ExplorerComparisonPanel
        activeEngine={activeEngine}
        locale={locale}
        onClearSamples={() => setTelemetrySamples([])}
        onSelectEngine={setActiveEngine}
        samples={telemetrySamples}
      />
    </div>
  )
}
