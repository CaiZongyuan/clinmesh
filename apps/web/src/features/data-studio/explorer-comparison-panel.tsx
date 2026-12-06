import type { AnalyticsEngineKind } from '@clinmesh/contracts/analytics'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { ActivityIcon, Trash2Icon } from 'lucide-react'
import { useMemo } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { EXPLORER_ENGINE_ORDER, type ExplorerTelemetrySample } from './types.ts'

interface EngineSummaryRow {
  readonly engine: AnalyticsEngineKind
  readonly label: string
  readonly sampleCount: number
  readonly coldStartMs: number | null
  readonly p50Ms: number | null
  readonly p95Ms: number | null
  readonly latestRowCount: number | null
  readonly latestHeapMb: number | null
  readonly latestTransport: string | null
  readonly latestDatasetKey: string | null
}

function percentile(values: readonly number[], pct: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1))
  const value = sorted[index]
  return value === undefined ? null : Math.round(value * 10) / 10
}

function engineDisplayName(engine: AnalyticsEngineKind, zh: boolean): string {
  switch (engine) {
    case 'chartjs':
      return zh ? 'Chart.js（基线）' : 'Chart.js (Baseline)'
    case 'vegalite':
      return 'Vega-Lite'
    case 'perspective':
      return 'Perspective'
    case 'mosaic':
      return 'Mosaic'
  }
}

export function ExplorerComparisonPanel({
  activeEngine,
  locale,
  onClearSamples,
  onSelectEngine,
  samples,
}: {
  readonly activeEngine: AnalyticsEngineKind
  readonly locale: WorkspaceLocale
  readonly samples: readonly ExplorerTelemetrySample[]
  readonly onSelectEngine: (engine: AnalyticsEngineKind) => void
  readonly onClearSamples: () => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'

  const summaries = useMemo<EngineSummaryRow[]>(() => {
    return EXPLORER_ENGINE_ORDER.map(engine => {
      const engineSamples = samples.filter(s => s.engine === engine)
      const latest = engineSamples[engineSamples.length - 1]
      const firstColdStart = engineSamples.find(s => s.coldStartMs > 0)?.coldStartMs ?? null
      const latencies = engineSamples.map(s => s.queryLatencyMs)
      return {
        engine,
        label: engineDisplayName(engine, zh),
        sampleCount: engineSamples.length,
        coldStartMs: firstColdStart !== null ? Math.round(firstColdStart * 10) / 10 : null,
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
        latestRowCount: latest ? latest.rowCount : null,
        latestHeapMb: latest ? latest.heapUsedMb : null,
        latestTransport: latest ? latest.transport : null,
        latestDatasetKey: latest ? latest.datasetKey : null,
      }
    })
  }, [samples, zh])

  return (
    <Card data-testid="explorer-comparison-panel">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ActivityIcon aria-hidden="true" className="size-4 text-info" />
            <CardTitle className="text-sm">
              {zh ? '四引擎实测对比观测栏（Live Telemetry）' : '4-Engine Comparison Telemetry Panel'}
            </CardTitle>
            <Badge className="font-mono text-[11px]" variant="secondary">
              {samples.length} {zh ? '次采样' : 'samples'}
            </Badge>
          </div>
          <Button
            disabled={samples.length === 0}
            onClick={onClearSamples}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Trash2Icon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '清空采样' : 'Reset Telemetry'}</span>
          </Button>
        </div>
        <CardDescription className="text-xs">
          {zh
            ? '在同一数据集上切换四个懒加载渲染引擎，实时记录冷启动耗时、查询延迟 P50 / P95、返回行数、JS 堆内存与传输协议，支持真实使用后优胜劣汰。'
            : 'Switch across all four lazy-loaded engines on the same dataset to compare cold-start ms, P50/P95 query latency, row count, JS heap MB, and transport.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto rounded-lg border">
          <Table className="text-xs">
            <TableHeader>
              <TableRow className="bg-muted/40">
                <TableHead>{zh ? '引擎' : 'Engine'}</TableHead>
                <TableHead className="text-right">{zh ? '采样数' : 'Runs'}</TableHead>
                <TableHead className="text-right">{zh ? '冷启动 (ms)' : 'Cold-Start (ms)'}</TableHead>
                <TableHead className="text-right">{zh ? '延迟 P50 (ms)' : 'P50 (ms)'}</TableHead>
                <TableHead className="text-right">{zh ? '延迟 P95 (ms)' : 'P95 (ms)'}</TableHead>
                <TableHead className="text-right">{zh ? '行数' : 'Rows'}</TableHead>
                <TableHead className="text-right">{zh ? 'JS 堆 (MB)' : 'JS Heap (MB)'}</TableHead>
                <TableHead>{zh ? '传输模式' : 'Transport'}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {summaries.map(row => {
                const isActive = row.engine === activeEngine
                return (
                  <TableRow
                    className={isActive ? 'bg-accent/40' : undefined}
                    data-engine-telemetry-row={row.engine}
                    data-sample-count={row.sampleCount}
                    key={row.engine}
                  >
                    <TableCell className="font-medium">
                      <div className="flex items-center gap-2">
                        <Button
                          className="h-6 px-1.5 text-xs font-medium"
                          onClick={() => onSelectEngine(row.engine)}
                          size="xs"
                          type="button"
                          variant={isActive ? 'secondary' : 'ghost'}
                        >
                          {row.label}
                        </Button>
                        {isActive ? (
                          <Badge className="text-[10px]" variant="outline">
                            {zh ? '当前' : 'Active'}
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {row.sampleCount}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {row.coldStartMs !== null ? row.coldStartMs.toFixed(1) : '—'}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {row.p50Ms !== null ? row.p50Ms.toFixed(1) : '—'}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {row.p95Ms !== null ? row.p95Ms.toFixed(1) : '—'}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {row.latestRowCount !== null ? row.latestRowCount.toLocaleString() : '—'}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {row.latestHeapMb !== null ? row.latestHeapMb.toFixed(1) : '—'}
                    </TableCell>
                    <TableCell>
                      {row.latestTransport ? (
                        <Badge className="font-mono text-[10px]" variant="outline">
                          {row.latestTransport}
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}
