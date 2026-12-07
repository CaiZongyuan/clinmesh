import type { AnalyticsDatasetDescriptor } from '@clinmesh/contracts/analytics'
import type { ColumnProfileMetrics } from '@clinmesh/contracts/data-sources'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Progress } from '@clinmesh/ui/components/progress'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BarChart3Icon,
  CheckCircle2Icon,
  CompassIcon,
  DatabaseIcon,
  FileArchiveIcon,
  FlaskConicalIcon,
  GitBranchIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Table2Icon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  dataStudioQueryKeys,
  inspectAnalyticsDataset,
  profileAnalyticsDataset,
  queryPerspectiveVirtual,
} from './api.ts'
import { AssetLineageSvg } from './asset-lineage-svg.tsx'

export type AssetInspectorSection = 'sample' | 'schema' | 'lineage' | 'governance'

function isAssetInspectorSection(val: string | null): val is AssetInspectorSection {
  return val === 'sample' || val === 'schema' || val === 'lineage' || val === 'governance'
}

function formatNatureLabel(nature: string, zh: boolean): string {
  switch (nature) {
    case 'observed':
      return zh ? '真实脱敏科研数据' : 'Observed'
    case 'reference':
      return zh ? '权威医学参考' : 'Reference'
    case 'mixed':
      return zh ? '混合数据' : 'Mixed'
    default:
      return zh ? '教学模拟数据' : 'Simulated'
  }
}

function formatClassificationLabel(classification: string, zh: boolean): string {
  switch (classification) {
    case 'public-deidentified':
      return zh ? '公开脱敏' : 'Public De-identified'
    case 'controlled-deidentified':
      return zh ? '受控脱敏' : 'Controlled De-identified'
    case 'reference-licensed':
      return zh ? '授权参考' : 'Licensed Reference'
    case 'synthetic':
      return zh ? '纯合成数据' : 'Synthetic'
    default:
      return classification
  }
}

function formatCatalogLayer(dataset: AnalyticsDatasetDescriptor, zh: boolean): string {
  if (dataset.nature === 'observed') return zh ? 'observed_research' : 'observed_research'
  if (dataset.datasetKey.startsWith('his_')) return zh ? 'hospital_live_his' : 'hospital_live_his'
  return zh ? 'specialty_cohorts' : 'specialty_cohorts'
}

function formatPolicyValue(val: unknown, zh: boolean): { readonly label: string; readonly variant: 'success' | 'warning' | 'destructive' | 'outline' } {
  if (val === 'allow') return { label: zh ? '允许' : 'Allow', variant: 'success' }
  if (val === 'confirm' || val === 'review') return { label: zh ? '需人工确认' : 'Confirm', variant: 'warning' }
  if (val === 'deny') return { label: zh ? '严禁' : 'Deny', variant: 'destructive' }
  return { label: String(val ?? '—'), variant: 'outline' }
}

function formatNum(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

function isSensitiveCol(colName: string): boolean {
  const lower = colName.toLowerCase()
  return lower.includes('mrn') || lower.includes('phone') || lower.includes('id_card') || lower.includes('ssn') || lower.includes('name')
}

function MiniHistogram({ column }: { readonly column: ColumnProfileMetrics }): React.JSX.Element {
  const bins = column.histogramBins
  if (!bins || bins.length === 0) return <span className="text-muted-foreground">—</span>
  const maxCount = Math.max(1, ...bins.map(b => b.count))
  return (
    <div
      aria-label={`Histogram ${column.name}`}
      className="flex h-7 w-24 items-end gap-0.5"
      title={bins.map(b => `[${formatNum(b.lowerBound)}, ${formatNum(b.upperBound)}]: ${b.count}`).join(' | ')}
    >
      {bins.slice(0, 8).map(bin => {
        const pct = Math.max(10, Math.round((bin.count / maxCount) * 100))
        return (
          <div
            className="flex-1 rounded-t-xs bg-primary/75"
            key={bin.binIndex}
            style={{ height: `${pct}%` }}
          />
        )
      })}
    </div>
  )
}

export interface AssetWorkbenchPanelProps {
  readonly dataset: AnalyticsDatasetDescriptor
  readonly locale: WorkspaceLocale
  readonly advancedMode?: boolean | undefined
  readonly initialSection?: AssetInspectorSection | undefined
  readonly onOpenInExplorer: (datasetKey: string) => void
  readonly onLaunchResearchStudy: (dataset: AnalyticsDatasetDescriptor) => void
  readonly onOpenClinicalExports: () => void
}

/**
 * Databricks Unity Catalog–inspired Asset Inspector Workbench.
 * Provides live de-identified sample rows, clinical-accessible schema & quality profiling,
 * interactive SVG lineage graph, and governance policy checks in one cohesive flow.
 */
export function AssetWorkbenchPanel({
  dataset,
  locale,
  advancedMode = false,
  initialSection = 'sample',
  onOpenInExplorer,
  onLaunchResearchStudy,
  onOpenClinicalExports,
}: AssetWorkbenchPanelProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [section, setSection] = useState<AssetInspectorSection>(initialSection)

  useEffect(() => {
    setSection(initialSection)
  }, [initialSection, dataset.datasetKey])

  // 1. Sample Data Preview (uses existing /api/analytics/v1/perspective/virtual)
  const sampleQuery = useQuery({
    enabled: section === 'sample',
    queryKey: ['data-studio', 'asset-sample', dataset.datasetKey],
    queryFn: ({ signal }) =>
      queryPerspectiveVirtual(
        {
          target: dataset.sourceKind === 'catalog-asset' && dataset.assetId
            ? { assetId: dataset.assetId, ...(dataset.version ? { version: dataset.version } : {}) }
            : dataset.modelId
              ? { modelId: dataset.modelId }
              : { assetId: dataset.datasetKey },
          viewConfig: {
            columns: dataset.columns.slice(0, 8).map(c => c.name),
            groupBy: [],
            splitBy: [],
            aggregates: {},
            filters: [],
            sort: [],
            limit: 12,
            offset: 0,
          },
          format: 'columnar-json',
        },
        signal,
      ),
    retry: false,
  })

  // 2. Clinical-accessible Column Quality Profile (/api/analytics/v1/datasets/:key/profile)
  const profileQuery = useQuery({
    enabled: section === 'schema',
    queryKey: dataStudioQueryKeys.analyticsProfile(dataset.datasetKey),
    queryFn: ({ signal }) => profileAnalyticsDataset(dataset.datasetKey, undefined, signal),
    retry: false,
  })

  // 3. Metadata, Lineage & Governance Policy (/api/analytics/v1/datasets/:key/inspect)
  const inspectQuery = useQuery({
    enabled: section === 'lineage' || section === 'governance',
    queryKey: dataStudioQueryKeys.analyticsInspect(dataset.datasetKey),
    queryFn: ({ signal }) => inspectAnalyticsDataset(dataset.datasetKey, signal),
    retry: false,
  })

  const sampleColNames = sampleQuery.data ? Object.keys(sampleQuery.data.columns) : []
  const sampleRowCount = sampleQuery.data?.rowCount ?? 0

  const usagePolicyEntries: Array<{ readonly key: string; readonly label: string; readonly value: unknown }> = (() => {
    const raw = inspectQuery.data?.usagePolicy
    const obj = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    return [
      { key: 'read', label: zh ? '院内查阅与探索' : 'Internal Read & Explore', value: obj.read ?? 'allow' },
      { key: 'analysis', label: zh ? '科研统计分析' : 'Research Statistics', value: obj.analysis ?? 'allow' },
      { key: 'llmEgress', label: zh ? '外部模型外发 (LLM Egress)' : 'External LLM Egress', value: obj.llmEgress ?? (dataset.nature === 'observed' ? 'confirm' : 'allow') },
      { key: 'remoteCompute', label: zh ? '远端算力调度' : 'Remote Compute', value: obj.remoteCompute ?? 'deny' },
      { key: 'modelTraining', label: zh ? '用于模型训练' : 'Model Training', value: obj.modelTraining ?? 'confirm' },
      { key: 'export', label: zh ? '脱敏数据导出' : 'De-identified Export', value: obj.export ?? 'allow' },
      { key: 'redistribution', label: zh ? '对外二次分发' : 'External Redistribution', value: obj.redistribution ?? (dataset.classification === 'public-deidentified' ? 'allow' : 'deny') },
    ]
  })()

  return (
    <Card className="overflow-hidden border-border/80" data-testid="databricks-asset-workbench">
      {/* Unity Catalog Style Asset Header */}
      <CardHeader className="border-b border-border/70 bg-muted/20 pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <DatabaseIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>clinmesh_lake</span>
              <span>›</span>
              <span>{formatCatalogLayer(dataset, zh)}</span>
              <span>›</span>
              <span className="font-semibold text-foreground">{dataset.datasetKey}</span>
            </div>
            <CardTitle className="text-base font-semibold text-foreground">
              {dataset.title}
            </CardTitle>
            {dataset.description ? (
              <CardDescription className="mt-1 text-xs">
                {dataset.description}
              </CardDescription>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Badge variant={dataset.nature === 'observed' ? 'success' : 'secondary'}>
                {formatNatureLabel(dataset.nature, zh)}
              </Badge>
              <Badge variant="outline">
                {formatClassificationLabel(dataset.classification, zh)}
              </Badge>
              {dataset.rowCountEstimate !== undefined ? (
                <Badge className="font-mono text-[10px] tabular-nums" variant="outline">
                  {dataset.rowCountEstimate.toLocaleString()} {zh ? '行' : 'rows'} × {dataset.columns.length} {zh ? '列' : 'cols'}
                </Badge>
              ) : null}
              {advancedMode && dataset.format ? (
                <Badge className="font-mono text-[10px]" variant="outline">
                  {dataset.format.toUpperCase()}
                </Badge>
              ) : null}
            </div>
          </div>

          {/* Primary Databricks -> Research Action Bar */}
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              data-testid="workbench-open-explorer-btn"
              onClick={() => onOpenInExplorer(dataset.datasetKey)}
              size="sm"
              type="button"
              variant="default"
            >
              <CompassIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '队列探索与 Table 1' : 'Explore & Table 1'}</span>
            </Button>
            <Button
              data-testid="workbench-launch-study-btn"
              onClick={() => onLaunchResearchStudy(dataset)}
              size="sm"
              type="button"
              variant="outline"
            >
              <FlaskConicalIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '发起科研课题' : 'Start Study'}</span>
              <ArrowUpRightIcon aria-hidden="true" className="size-3" />
            </Button>
            <Button
              data-testid="workbench-open-exports-btn"
              onClick={onOpenClinicalExports}
              size="sm"
              type="button"
              variant="ghost"
            >
              <FileArchiveIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '脱敏导出' : 'Export'}</span>
            </Button>
          </div>
        </div>

        {/* Unity Catalog Sub-Tabs */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl
            aria-label={zh ? '资产详情视角切换' : 'Asset inspector views'}
            data-testid="asset-workbench-subtabs"
            onValueChange={val => {
              if (isAssetInspectorSection(val)) setSection(val)
            }}
            value={section}
          >
            <SegmentedControlItem data-testid="asset-subtab-sample" value="sample">
              <Table2Icon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '概览与样本数据' : 'Sample Data'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="asset-subtab-schema" value="schema">
              <BarChart3Icon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '字段与质量体检' : 'Schema & Quality'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="asset-subtab-lineage" value="lineage">
              <GitBranchIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '数据血缘' : 'Lineage'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="asset-subtab-governance" value="governance">
              <ShieldCheckIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '合规与权限策略' : 'Governance'}</span>
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
      </CardHeader>

      <CardContent className="pt-4">
        {/* 1. Overview & Live De-identified Sample Data */}
        {section === 'sample' ? (
          <div className="flex flex-col gap-3" data-testid="asset-sample-preview-panel">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {zh
                  ? `实时抽样展示前 ${sampleRowCount || 12} 行脱敏记录（直连标识字段自动掩码）`
                  : `Showing first ${sampleRowCount || 12} de-identified sample rows`}
              </span>
              {sampleQuery.data ? (
                <span className="font-mono text-[11px] tabular-nums">
                  {zh ? `共 ${sampleQuery.data.totalRowsEstimate.toLocaleString()} 行 · ${sampleQuery.data.durationMs.toFixed(1)}ms` : `${sampleQuery.data.totalRowsEstimate.toLocaleString()} total rows`}
                </span>
              ) : null}
            </div>

            {sampleQuery.isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-28 w-full" />
              </div>
            ) : sampleColNames.length > 0 && sampleRowCount > 0 ? (
              <div className="overflow-x-auto rounded-lg border border-border">
                <Table className="text-xs">
                  <TableHeader>
                    <TableRow className="bg-muted/40">
                      <TableHead className="w-10 text-center font-mono text-[10px]">#</TableHead>
                      {sampleColNames.map(col => (
                        <TableHead className="font-mono text-[11px]" key={col}>
                          {col}
                        </TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {Array.from({ length: Math.min(sampleRowCount, 12) }, (_, rowIdx) => (
                      <TableRow key={rowIdx}>
                        <TableCell className="text-center font-mono text-[10px] text-muted-foreground tabular-nums">
                          {rowIdx + 1}
                        </TableCell>
                        {sampleColNames.map(col => {
                          const rawVal = sampleQuery.data?.columns[col]?.[rowIdx]
                          const display = isSensitiveCol(col)
                            ? '•••'
                            : rawVal === null || rawVal === undefined
                              ? '—'
                              : String(rawVal)
                          return (
                            <TableCell className="max-w-44 truncate tabular-nums" key={col}>
                              {display}
                            </TableCell>
                          )
                        })}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="rounded-lg border border-border bg-muted/20 p-4 text-xs text-muted-foreground">
                {zh
                  ? `该数据集包含 ${dataset.columns.length} 个字段（${dataset.columns.slice(0, 6).map(c => c.label ?? c.name).join('、')}），点击「队列探索与 Table 1」可进行分组聚合分析。`
                  : `This dataset exposes ${dataset.columns.length} columns; open Explore & Table 1 to inspect distributions.`}
              </div>
            )}
          </div>
        ) : null}

        {/* 2. Schema & Quality Profiling (Clinical-accessible via /api/analytics/v1/datasets/:key/profile) */}
        {section === 'schema' ? (
          <div className="flex flex-col gap-3" data-testid="asset-schema-quality-panel">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                {zh
                  ? '全列缺失率、分位数 (P25/P50/P75)、8 桶分布直方图与异常值 / 敏感标识自动检测'
                  : 'Per-column missingness, quartiles, 8-bin distributions, IQR outliers, and PII indicators'}
              </span>
              <Button
                disabled={profileQuery.isFetching}
                onClick={() => void profileQuery.refetch()}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '刷新质量体检' : 'Refresh Profile'}</span>
              </Button>
            </div>

            {profileQuery.isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-36 w-full" />
              </div>
            ) : profileQuery.data ? (
              <div className="overflow-x-auto rounded-lg border border-border">
                <Table className="text-xs">
                  <TableHeader>
                    <TableRow className="bg-muted/40">
                      <TableHead>{zh ? '临床字段 / 类型' : 'Column / Type'}</TableHead>
                      <TableHead>{zh ? '缺失率' : 'Missing %'}</TableHead>
                      <TableHead className="text-right">{zh ? '唯一值' : 'Distinct'}</TableHead>
                      <TableHead>{zh ? '分位数 (P25 / P50 / P75)' : 'Quantiles'}</TableHead>
                      <TableHead>{zh ? '分布直方图' : 'Distribution'}</TableHead>
                      <TableHead>{zh ? '质量提示 / 脱敏保护' : 'Alerts / PII'}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {profileQuery.data.columns.map(col => {
                      const missingPct = Math.round(col.missingRate * 1000) / 10
                      return (
                        <TableRow key={col.name}>
                          <TableCell>
                            <div className="font-medium text-foreground">{col.name}</div>
                            <div className="font-mono text-[10px] text-muted-foreground">{col.duckdbType}</div>
                          </TableCell>
                          <TableCell className="w-36">
                            <div className="flex items-center gap-2">
                              <Progress className="h-1.5 w-14" value={missingPct} />
                              <span className="font-mono text-[11px] tabular-nums">{missingPct}%</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono text-[11px] tabular-nums">
                            {col.distinctCount.toLocaleString()}
                          </TableCell>
                          <TableCell className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {col.p50 !== undefined
                              ? `${formatNum(col.p25)} / ${formatNum(col.p50)} / ${formatNum(col.p75)}`
                              : '—'}
                          </TableCell>
                          <TableCell>
                            <MiniHistogram column={col} />
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1">
                              {col.iqrOutlierCount !== undefined && col.iqrOutlierCount > 0 ? (
                                <Badge className="gap-1 text-[10px] text-warning" variant="outline">
                                  <AlertTriangleIcon aria-hidden="true" className="size-3" />
                                  <span>{zh ? `异常值 ${col.iqrOutlierCount}` : `IQR: ${col.iqrOutlierCount}`}</span>
                                </Badge>
                              ) : null}
                              {col.topValuesRedactedReason === 'identifier-column' ? (
                                <Badge className="gap-1 text-[10px]" variant="secondary">
                                  <ShieldAlertIcon aria-hidden="true" className="size-3 text-info" />
                                  <span>{zh ? '标识列已脱敏' : 'PII Redacted'}</span>
                                </Badge>
                              ) : null}
                              {col.topValuesRedactedReason !== 'identifier-column' && (!col.iqrOutlierCount || col.iqrOutlierCount === 0) ? (
                                <span className="text-[11px] text-success">
                                  {col.p50 !== undefined ? (zh ? '连续分布正常' : 'Numeric OK') : (zh ? '正常' : 'Clean')}
                                </span>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            ) : (
              /* Fallback to dataset column schema if profile endpoint is unavailable */
              <div className="overflow-x-auto rounded-lg border border-border">
                <Table className="text-xs">
                  <TableHeader>
                    <TableRow className="bg-muted/40">
                      <TableHead>{zh ? '字段名' : 'Column'}</TableHead>
                      <TableHead>{zh ? '显示名称' : 'Label'}</TableHead>
                      <TableHead>{zh ? '数据类型' : 'Type'}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {dataset.columns.map(col => (
                      <TableRow key={col.name}>
                        <TableCell className="font-mono">{col.name}</TableCell>
                        <TableCell>{col.label ?? col.name}</TableCell>
                        <TableCell className="font-mono text-muted-foreground">{col.type}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        ) : null}

        {/* 3. Databricks-Style SVG Data Lineage Graph */}
        {section === 'lineage' ? (
          inspectQuery.isLoading ? (
            <Skeleton className="h-44 w-full" />
          ) : (
            <AssetLineageSvg
              datasetKey={dataset.datasetKey}
              datasetTitle={dataset.title}
              downstream={inspectQuery.data?.downstreamLineage ?? []}
              locale={locale}
              nature={dataset.nature}
              upstream={inspectQuery.data?.upstreamLineage ?? []}
            />
          )
        ) : null}

        {/* 4. Asset Governance, Usage Policy & 4-Redline Compliance Checklist */}
        {section === 'governance' ? (
          <div className="grid gap-4 md:grid-cols-2" data-testid="asset-governance-policy-panel">
            <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <ShieldCheckIcon aria-hidden="true" className="size-4 text-info" />
                <span>{zh ? '数据使用权限矩阵 (Usage Policy)' : 'Asset Usage Policy'}</span>
              </div>
              <div className="divide-y divide-border/60 text-xs">
                {usagePolicyEntries.map(entry => {
                  const status = formatPolicyValue(entry.value, zh)
                  return (
                    <div className="flex items-center justify-between gap-2 py-2" key={entry.key}>
                      <span className="text-foreground">{entry.label}</span>
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </div>
                  )
                })}
              </div>
              {inspectQuery.data?.license || inspectQuery.data?.attribution ? (
                <div className="mt-1 border-t border-border pt-2 text-[11px] text-muted-foreground">
                  {inspectQuery.data.license ? <div>{zh ? '许可协议：' : 'License: '}{inspectQuery.data.license}</div> : null}
                  {inspectQuery.data.attribution ? <div>{zh ? '署名来源：' : 'Attribution: '}{inspectQuery.data.attribution}</div> : null}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <CheckCircle2Icon aria-hidden="true" className="size-4 text-success" />
                <span>{zh ? '医学科研数据四红线合规核验' : 'Four Clinical Data Redlines'}</span>
              </div>
              <div className="flex flex-col gap-2 text-xs">
                <Alert>
                  <CheckCircle2Icon aria-hidden="true" className="text-success" />
                  <AlertTitle className="text-xs">
                    {dataset.nature === 'observed'
                      ? (zh ? '已验证真实观测属性（可用于科研发表）' : 'Verified Observed Data')
                      : (zh ? '模拟 / 教学数据隔离保护中' : 'Simulated Data Isolated')}
                  </AlertTitle>
                  <AlertDescription className="text-[11px]">
                    {dataset.nature === 'observed'
                      ? (zh ? '该资产标记为真实脱敏观测数据，允许进入科研工作室立项分析。' : 'Cleared for observed-only clinical research studies.')
                      : (zh ? '系统已自动阻断教学模拟数据流入真实科研课题，避免污染统计结论。' : 'Automatically blocked from observed-only research protocols.')}
                  </AlertDescription>
                </Alert>
                <div className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2.5 text-[11px] text-muted-foreground">
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                    <span>{zh ? '零直接身份标识（直连 PHI 永不入库与日志）' : 'Zero direct PHI identifiers stored or logged'}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                    <span>{zh ? 'Case Truth 与诊断标准答案硬隔离' : 'Case Truth permanently hard-isolated'}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                    <span>{zh ? '所有查询经受控网关执行，禁止任意 SQL 写操作' : 'Read-only analytics gateway; zero arbitrary SQL writes'}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
