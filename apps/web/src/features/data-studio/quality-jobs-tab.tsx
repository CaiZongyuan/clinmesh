import {
  COMPUTE_JOB_SCHEMA_VERSION,
  type ComputeLogStream,
} from '@clinmesh/contracts/compute-job'
import type { ColumnProfileMetrics } from '@clinmesh/contracts/data-sources'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Progress } from '@clinmesh/ui/components/progress'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  BarChart3Icon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CpuIcon,
  InfoIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon,
  UploadCloudIcon,
  XCircleIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  cancelComputeJob,
  DataStudioApiError,
  dataStudioQueryKeys,
  getAssetProfile,
  getComputeJobLogs,
  listAnalyticsDatasets,
  listCatalogAssets,
  listComputeJobs,
  listComputeProviders,
  profileAnalyticsDataset,
  publishComputeJob,
  runAssetProfile,
  submitComputeJob,
} from './api.ts'

const TABULAR_STORAGE_FORMATS = new Set(['parquet', 'csv', 'tsv', 'ndjson', 'jsonl'])

interface ProfileTargetOption {
  readonly value: string
  readonly kind: 'catalog' | 'analytics'
  readonly id: string
  readonly version?: string | undefined
  readonly label: string
}

function isComputeLogStream(value: string | null): value is ComputeLogStream {
  return value === 'combined' || value === 'stdout' || value === 'stderr'
}

function formatNum(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

function isNotFoundProfileError(error: unknown): boolean {
  return error instanceof DataStudioApiError
    && (error.status === 404 || error.code === 'DATASET_PROFILE_NOT_FOUND')
}

function ColumnHistogram({ column }: { readonly column: ColumnProfileMetrics }): React.JSX.Element {
  const bins = column.histogramBins
  if (!bins || bins.length === 0) {
    return <span className="text-muted-foreground">—</span>
  }
  const maxCount = Math.max(1, ...bins.map(b => b.count))
  return (
    <div
      aria-label={`Histogram for ${column.name}`}
      className="flex h-8 w-28 items-end gap-0.5"
      title={bins.map(b => `[${formatNum(b.lowerBound)}, ${formatNum(b.upperBound)}]: ${b.count}`).join(' | ')}
    >
      {bins.slice(0, 8).map(bin => {
        const pct = Math.max(8, Math.round((bin.count / maxCount) * 100))
        return (
          <div
            className="flex-1 rounded-t-xs bg-primary/80"
            key={bin.binIndex}
            style={{ height: `${pct}%` }}
          />
        )
      })}
    </div>
  )
}

export function QualityJobsTab({
  initialAssetId,
  initialAssetVersion,
  locale,
  session,
}: {
  readonly initialAssetId?: string | undefined
  readonly initialAssetVersion?: string | undefined
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const queryClient = useQueryClient()

  const [selectedValue, setSelectedValue] = useState<string>(
    initialAssetId ? (initialAssetVersion ? `${initialAssetId}@${initialAssetVersion}` : initialAssetId) : '',
  )
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [logStream, setLogStream] = useState<ComputeLogStream>('combined')

  useEffect(() => {
    if (initialAssetId) {
      setSelectedValue(initialAssetVersion ? `${initialAssetId}@${initialAssetVersion}` : initialAssetId)
    }
  }, [initialAssetId, initialAssetVersion])

  const assetsQuery = useQuery({
    queryKey: dataStudioQueryKeys.catalogAssets(session.actor.workspaceId),
    enabled: isAdmin,
    queryFn: ({ signal }) => listCatalogAssets(undefined, signal),
  })

  // Load clinical analytics datasets for ALL roles so admins also get live cohort profiling
  // when no external tabular Parquet assets have been imported into the catalog yet.
  const analyticsDatasetsQuery = useQuery({
    queryKey: dataStudioQueryKeys.analyticsDatasets(session.actor.workspaceId, session.actor.epoch),
    queryFn: ({ signal }) => listAnalyticsDatasets(signal),
  })

  const catalogAssets = assetsQuery.data?.items ?? []
  const analyticsDatasets = analyticsDatasetsQuery.data?.datasets ?? []

  // Build unified profileable target list: tabular catalog Parquet/CSV assets first,
  // then live clinical analytics cohorts sorted with populated cohorts first.
  const profileTargets = useMemo<readonly ProfileTargetOption[]>(() => {
    const options: ProfileTargetOption[] = []
    const seenIds = new Set<string>()

    if (isAdmin) {
      for (const asset of catalogAssets) {
        const format = asset.manifest.storage.format.toLowerCase()
        if (!TABULAR_STORAGE_FORMATS.has(format)) continue
        if (asset.assetId.startsWith('lakehouse.')) continue
        const value = `${asset.assetId}@${asset.version}`
        seenIds.add(asset.assetId)
        options.push({
          value,
          kind: 'catalog',
          id: asset.assetId,
          version: asset.version,
          label: `${asset.manifest.title} (${asset.assetId}@${asset.version})`,
        })
      }
    }

    const sortedAnalytics = [...analyticsDatasets].toSorted(
      (a, b) => (b.rowCountEstimate ?? 0) - (a.rowCountEstimate ?? 0),
    )
    for (const ds of sortedAnalytics) {
      if (ds.assetId && seenIds.has(ds.assetId)) continue
      seenIds.add(ds.datasetKey)
      const rowSuffix = ds.rowCountEstimate !== undefined ? ` · ${ds.rowCountEstimate.toLocaleString()} ${zh ? '行' : 'rows'}` : ''
      options.push({
        value: ds.datasetKey,
        kind: 'analytics',
        id: ds.datasetKey,
        label: `${ds.title}${rowSuffix}`,
      })
    }

    if (isAdmin) {
      for (const asset of catalogAssets) {
        const format = asset.manifest.storage.format.toLowerCase()
        if (!TABULAR_STORAGE_FORMATS.has(format)) continue
        if (!asset.assetId.startsWith('lakehouse.')) continue
        const bareKey = asset.assetId.slice('lakehouse.'.length)
        if (seenIds.has(bareKey) || seenIds.has(asset.assetId)) continue
        seenIds.add(asset.assetId)
        options.push({
          value: `${asset.assetId}@${asset.version}`,
          kind: 'catalog',
          id: asset.assetId,
          version: asset.version,
          label: `${asset.manifest.title} (${asset.assetId}@${asset.version})`,
        })
      }
    }

    return options
  }, [isAdmin, catalogAssets, analyticsDatasets, zh])

  const activeTarget = useMemo<ProfileTargetOption | null>(() => {
    if (profileTargets.length === 0) return null
    if (selectedValue) {
      const exact = profileTargets.find(t => t.value === selectedValue || t.id === selectedValue)
      if (exact) return exact
    }
    return profileTargets[0] ?? null
  }, [profileTargets, selectedValue])

  const profileQuery = useQuery({
    enabled: activeTarget !== null,
    queryKey: activeTarget?.kind === 'catalog'
      ? dataStudioQueryKeys.profile(activeTarget.id, activeTarget.version)
      : dataStudioQueryKeys.analyticsProfile(activeTarget?.id ?? 'none'),
    queryFn: ({ signal }) => {
      if (!activeTarget) return Promise.reject(new Error('No dataset selected'))
      return activeTarget.kind === 'catalog'
        ? getAssetProfile(activeTarget.id, activeTarget.version, signal)
        : profileAnalyticsDataset(activeTarget.id, undefined, signal)
    },
    retry: false,
  })

  interface RunProfileVariables {
    readonly target: ProfileTargetOption
    readonly forceRefresh: boolean
  }

  const runProfileMutation = useMutation({
    mutationFn: ({ target, forceRefresh }: RunProfileVariables) =>
      target.kind === 'catalog'
        ? runAssetProfile(target.id, {
            ...(target.version ? { version: target.version } : {}),
            forceRefresh,
          })
        : profileAnalyticsDataset(target.id, { forceRefresh }),
    onSuccess: (report, { target }) => {
      queryClient.setQueryData(
        target.kind === 'catalog'
          ? dataStudioQueryKeys.profile(target.id, target.version)
          : dataStudioQueryKeys.analyticsProfile(target.id),
        report,
      )
    },
  })

  const providersQuery = useQuery({
    queryKey: dataStudioQueryKeys.computeProviders(session.actor.workspaceId),
    queryFn: ({ signal }) => listComputeProviders(signal),
  })

  const jobsQuery = useQuery({
    queryKey: dataStudioQueryKeys.computeJobs(session.actor.workspaceId),
    queryFn: ({ signal }) => listComputeJobs(50, signal),
  })

  const jobs = jobsQuery.data?.items ?? []
  const effectiveJobId = selectedJobId ?? jobs[0]?.id ?? null
  const activeJob = jobs.find(j => j.id === effectiveJobId) ?? null

  const logsQuery = useQuery({
    enabled: effectiveJobId !== null,
    queryKey: dataStudioQueryKeys.computeJobLogs(effectiveJobId ?? 'none', logStream),
    queryFn: ({ signal }) => getComputeJobLogs(effectiveJobId!, { stream: logStream, limit: 200 }, signal),
  })

  const demoJobMutation = useMutation({
    mutationFn: () =>
      submitComputeJob({
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: `qc-demo-${Date.now()}`,
        kind: 'validation',
        providerKind: 'trusted-sql',
        title: zh ? 'DuckDB 队列质量自检示范作业' : 'DuckDB Cohort Quality Check Demo',
        inputs: [],
        program: {
          entrypoint: 'sql',
          inlineScript: 'SELECT 180 AS cohort_rows, 0 AS missing_patient_id, 100.0 AS schema_completeness_pct',
        },
        parameters: {},
        envAllowlist: [],
        timeoutMs: 15_000,
        expectedOutputs: [],
        allowPublishOnVerify: false,
      }, true),
    onSuccess: async (res) => {
      setSelectedJobId(res.job.id)
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.computeJobs(session.actor.workspaceId),
      })
    },
  })

  const cancelJobMutation = useMutation({
    mutationFn: (jobId: string) => cancelComputeJob(jobId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.computeJobs(session.actor.workspaceId),
      })
    },
  })

  const publishJobMutation = useMutation({
    mutationFn: (jobId: string) => publishComputeJob(jobId, false),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.computeJobs(session.actor.workspaceId),
      })
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.catalogAssets(session.actor.workspaceId),
      })
    },
  })

  // Always read profile exclusively from the active asset's query cache (eliminates cross-asset stale shadowing).
  const profile = profileQuery.data
  const profileUncomputed = profileQuery.isError && isNotFoundProfileError(profileQuery.error)
  const profileRealError = profileQuery.isError && !profileUncomputed
  const selectItems = useMemo(
    () => profileTargets.map(t => ({ value: t.value, label: t.label })),
    [profileTargets],
  )

  return (
    <div className="flex flex-col gap-5" data-testid="data-studio-quality-jobs-tab">
      {/* Top Section: DuckDB Data Profiler */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <BarChart3Icon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {zh ? 'DuckDB 数据质量画像（Data Profiler）' : 'DuckDB Dataset Quality Profiler'}
              </CardTitle>
              {profile ? (
                <Badge className="font-mono text-[10px]" variant="secondary">
                  {profile.rowCount.toLocaleString()} {zh ? '行' : 'rows'} × {profile.columnCount} {zh ? '列' : 'cols'} · {profile.durationMs}ms
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                disabled={profileTargets.length === 0}
                items={selectItems}
                onValueChange={val => {
                  if (!val) return
                  runProfileMutation.reset()
                  setSelectedValue(val)
                }}
                value={activeTarget?.value ?? null}
              >
                <SelectTrigger
                  aria-label={zh ? '选择目录资产' : 'Select catalog asset'}
                  className="h-8 w-72 text-xs"
                  data-testid="profiler-asset-select"
                >
                  <SelectValue placeholder={zh ? '选择要体检的数据集…' : 'Select dataset…'} />
                </SelectTrigger>
                <SelectContent>
                  {profileTargets.map(target => (
                    <SelectItem key={target.value} value={target.value}>
                      {target.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                data-testid="run-asset-profile-btn"
                disabled={!activeTarget || runProfileMutation.isPending}
                onClick={() => {
                  if (!activeTarget) return
                  runProfileMutation.mutate({
                    target: activeTarget,
                    forceRefresh: true,
                  })
                }}
                size="xs"
                type="button"
              >
                <PlayIcon aria-hidden="true" className="mr-1 size-3" />
                <span>{runProfileMutation.isPending ? (zh ? '体检计算中…' : 'Profiling…') : (zh ? '执行质量体检' : 'Run Profile')}</span>
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '自动统计每列缺失率、唯一率、分位数（P25/P50/P75）、8 桶分布直方图、IQR 异常值数量与敏感列 PII 脱敏保护。'
              : 'Computes per-column missingness %, distinct/unique rate, P25/P50/P75 quantiles, 8-bin histograms, IQR outlier counts, and PII redaction indicators.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {profileRealError ? (
            <Alert data-testid="profiler-query-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据画像加载失败' : 'Failed to Load Asset Profile'}</AlertTitle>
              <AlertDescription className="text-xs">
                {profileQuery.error instanceof Error ? profileQuery.error.message : String(profileQuery.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {profileUncomputed ? (
            <Alert>
              <InfoIcon aria-hidden="true" className="size-4" />
              <AlertTitle>{zh ? '该资产尚未建立体检缓存' : 'Profile Not Cached Yet'}</AlertTitle>
              <AlertDescription className="text-xs">
                {zh
                  ? '点击右上角「执行质量体检」即可通过 DuckDB 实时计算字段缺失率、分位数与 8 桶直方图。'
                  : 'Click "Run Profile" above to compute column completeness, quantiles, and histograms with DuckDB.'}
              </AlertDescription>
            </Alert>
          ) : null}

          {runProfileMutation.isError ? (
            <Alert data-testid="profiler-run-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据画像执行失败' : 'Profiling Failed'}</AlertTitle>
              <AlertDescription className="text-xs">
                {runProfileMutation.error instanceof Error ? runProfileMutation.error.message : String(runProfileMutation.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {profile ? (
            <div className="overflow-x-auto rounded-lg border" data-testid="profiler-columns-table">
              <Table className="text-xs">
                <TableHeader>
                  <TableRow className="bg-muted/40">
                    <TableHead>{zh ? '字段 / DuckDB 类型' : 'Column / Type'}</TableHead>
                    <TableHead>{zh ? '缺失率' : 'Missing %'}</TableHead>
                    <TableHead className="text-right">{zh ? '唯一值 / 唯一率' : 'Distinct / Unique'}</TableHead>
                    <TableHead>{zh ? '分位数 (P25 / P50 / P75)' : 'Quantiles (P25 / P50 / P75)'}</TableHead>
                    <TableHead>{zh ? '8 桶直方图' : '8-Bin Histogram'}</TableHead>
                    <TableHead>{zh ? '异常值 / PII 保护' : 'Outliers / Redaction'}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {profile.columns.map(col => {
                    const missingPct = Math.round(col.missingRate * 1000) / 10
                    const uniquePct = Math.round(col.uniqueRate * 1000) / 10
                    return (
                      <TableRow key={col.name}>
                        <TableCell>
                          <div className="font-mono font-medium text-foreground">{col.name}</div>
                          <div className="font-mono text-[10px] text-muted-foreground">{col.duckdbType}</div>
                        </TableCell>
                        <TableCell className="w-36">
                          <div className="flex items-center gap-2">
                            <Progress className="h-1.5 w-16" value={missingPct} />
                            <span className="font-mono text-[11px] tabular-nums">{missingPct}%</span>
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-mono text-[11px] tabular-nums">
                          {col.distinctCount.toLocaleString()} ({uniquePct}%)
                        </TableCell>
                        <TableCell className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {col.p50 !== undefined
                            ? `${formatNum(col.p25)} / ${formatNum(col.p50)} / ${formatNum(col.p75)}`
                            : '—'}
                        </TableCell>
                        <TableCell>
                          <ColumnHistogram column={col} />
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1">
                            {col.iqrOutlierCount !== undefined && col.iqrOutlierCount > 0 ? (
                              <Badge className="gap-1 font-mono text-[10px] text-warning" variant="outline">
                                <AlertTriangleIcon aria-hidden="true" className="size-3" />
                                <span>IQR: {col.iqrOutlierCount}</span>
                              </Badge>
                            ) : null}
                            {col.topValuesRedactedReason === 'identifier-column' ? (
                              <Badge className="gap-1 font-mono text-[10px]" variant="secondary">
                                <ShieldAlertIcon aria-hidden="true" className="size-3 text-info" />
                                <span>{col.topValuesRedactedReason}</span>
                              </Badge>
                            ) : col.topValuesRedactedReason ? (
                              <Badge className="font-mono text-[10px]" variant="outline">
                                {col.topValuesRedactedReason === 'high-cardinality'
                                  ? (zh ? '高基数连续列' : 'high-cardinality')
                                  : col.topValuesRedactedReason === 'numeric-column'
                                    ? (zh ? '数值分布列' : 'numeric')
                                    : col.topValuesRedactedReason}
                              </Badge>
                            ) : col.topValues && col.topValues.length > 0 ? (
                              <span className="truncate font-mono text-[10px] text-muted-foreground">
                                {col.topValues.slice(0, 2).map(tv => `${tv.value}(${tv.count})`).join(', ')}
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
          ) : !profileRealError && !profileUncomputed ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              {profileQuery.isLoading
                ? (zh ? '正在通过 DuckDB 计算数据集质量画像…' : 'Computing DuckDB dataset profile…')
                : (zh ? '选择一个数据集并点击「执行质量体检」查看列级缺失率与分布直方图。' : 'Select a dataset and run profiling to inspect column distributions.')}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Bottom Section: Compute Runtime Providers, Jobs & Streaming Logs */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <CpuIcon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {zh ? '统一计算作业监控（Compute Jobs）' : 'Compute Runtime & Job Monitor'}
              </CardTitle>
              {providersQuery.data ? (
                <Badge variant="outline">
                  trustProfile: {providersQuery.data.trustProfile}
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                data-testid="run-demo-compute-job-btn"
                disabled={demoJobMutation.isPending}
                onClick={() => demoJobMutation.mutate()}
                size="xs"
                type="button"
                variant="outline"
              >
                <SparklesIcon aria-hidden="true" className="mr-1 size-3.5 text-info" />
                <span>{demoJobMutation.isPending ? (zh ? '执行中…' : 'Running…') : (zh ? '运行示范质控 SQL 作业' : 'Run Demo QC SQL Job')}</span>
              </Button>
              <Button
                disabled={jobsQuery.isFetching}
                onClick={() => {
                  void providersQuery.refetch()
                  void jobsQuery.refetch()
                }}
                size="xs"
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className="mr-1 size-3.5" />
                <span>{zh ? '刷新作业' : 'Refresh Jobs'}</span>
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '展示可用 Compute Provider 状态、作业执行日志，并支持人工取消与「先校验再发布（Verify-then-Publish）」至 Data Catalog。'
              : 'Monitor Compute Providers and job execution logs, with explicit confirmation for cancellation and verify-then-publish.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {/* Provider Capability Badges */}
          {providersQuery.data ? (
            <div className="flex flex-wrap items-center gap-2" data-testid="compute-providers-strip">
              {providersQuery.data.providers.map(provider => (
                <div className="flex items-center gap-1.5 rounded-md border bg-muted/20 px-2.5 py-1 text-xs" key={provider.kind}>
                  {provider.available ? (
                    <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-success" />
                  ) : (
                    <XCircleIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  )}
                  <span className="font-mono font-medium">{provider.kind}</span>
                  <Badge className="text-[10px]" variant="outline">{provider.isolationLevel}</Badge>
                </div>
              ))}
            </div>
          ) : null}

          {providersQuery.isError ? (
            <Alert data-testid="compute-providers-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '计算提供方状态加载失败' : 'Failed to Load Compute Providers'}</AlertTitle>
              <AlertDescription className="text-xs">
                {providersQuery.error instanceof Error ? providersQuery.error.message : String(providersQuery.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {jobsQuery.isError ? (
            <Alert data-testid="compute-jobs-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '计算作业列表加载失败' : 'Failed to Load Compute Jobs'}</AlertTitle>
              <AlertDescription className="text-xs">
                {jobsQuery.error instanceof Error ? jobsQuery.error.message : String(jobsQuery.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {cancelJobMutation.isError || publishJobMutation.isError || demoJobMutation.isError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '作业操作失败' : 'Job Action Failed'}</AlertTitle>
              <AlertDescription className="text-xs">
                {cancelJobMutation.error instanceof Error
                  ? cancelJobMutation.error.message
                  : publishJobMutation.error instanceof Error
                    ? publishJobMutation.error.message
                    : demoJobMutation.error instanceof Error
                      ? demoJobMutation.error.message
                      : ''}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Job Queue Table */}
            <div className="overflow-x-auto rounded-lg border lg:col-span-7">
              <Table className="text-xs">
                <TableHeader>
                  <TableRow className="bg-muted/40">
                    <TableHead>{zh ? '作业 / 类型' : 'Job / Kind'}</TableHead>
                    <TableHead>{zh ? '状态' : 'Status'}</TableHead>
                    <TableHead>{zh ? '发布态' : 'Publish'}</TableHead>
                    <TableHead className="text-right">{zh ? '操作' : 'Actions'}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {jobs.length === 0 ? (
                    <TableRow>
                      <TableCell className="py-8 text-center text-muted-foreground" colSpan={4}>
                        {jobsQuery.isLoading
                          ? (zh ? '正在加载计算作业…' : 'Loading jobs…')
                          : (zh ? '暂无历史计算作业，可点击右上角「运行示范质控 SQL 作业」立即体验沙箱执行与实时日志流。' : 'No compute jobs recorded yet. Click "Run Demo QC SQL Job" above to try sandboxed execution.')}
                      </TableCell>
                    </TableRow>
                  ) : (
                    jobs.map(job => {
                      const canCancel = job.status === 'queued' || job.status === 'starting' || job.status === 'running'
                      const canPublish = job.status === 'completed' && job.publishStatus !== 'published'
                      return (
                        <TableRow
                          className={effectiveJobId === job.id ? 'bg-accent/40' : undefined}
                          key={job.id}
                        >
                          <TableCell>
                            <Button
                              className="h-auto p-0 text-left font-medium text-foreground"
                              onClick={() => setSelectedJobId(job.id)}
                              size="xs"
                              type="button"
                              variant="link"
                            >
                              {job.title}
                            </Button>
                            <div className="font-mono text-[10px] text-muted-foreground">
                              {job.id} · {job.kind} · {job.providerKind}
                            </div>
                          </TableCell>
                          <TableCell>
                            <Badge variant={job.status === 'completed' ? 'secondary' : job.status === 'failed' ? 'destructive' : 'outline'}>
                              {job.status}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            <Badge className="font-mono text-[10px]" variant="outline">
                              {job.publishStatus}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="inline-flex items-center gap-1">
                              {canCancel ? (
                                <Button
                                  data-agent-confirm=""
                                  data-testid={`cancel-job-btn-${job.id}`}
                                  disabled={cancelJobMutation.isPending}
                                  onClick={() => cancelJobMutation.mutate(job.id)}
                                  size="xs"
                                  type="button"
                                  variant="destructive"
                                >
                                  {zh ? '取消' : 'Cancel'}
                                </Button>
                              ) : null}
                              {canPublish ? (
                                <Button
                                  data-agent-confirm=""
                                  data-testid={`publish-job-btn-${job.id}`}
                                  disabled={publishJobMutation.isPending}
                                  onClick={() => publishJobMutation.mutate(job.id)}
                                  size="xs"
                                  type="button"
                                  variant="secondary"
                                >
                                  <UploadCloudIcon aria-hidden="true" className="mr-1 size-3" />
                                  <span>{zh ? '校验并发布' : 'Verify & Publish'}</span>
                                </Button>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      )
                    })
                  )}
                </TableBody>
              </Table>
            </div>

            {/* Streaming Log Viewer */}
            <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3 lg:col-span-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <TerminalIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  <span>{activeJob ? `${zh ? '作业日志' : 'Job Logs'}: ${activeJob.id}` : (zh ? '作业日志查看器' : 'Job Log Viewer')}</span>
                </div>
                <SegmentedControl
                  aria-label={zh ? '日志流筛选' : 'Log stream filter'}
                  onValueChange={val => {
                    if (isComputeLogStream(val)) setLogStream(val)
                  }}
                  value={logStream}
                >
                  <SegmentedControlItem value="combined">All</SegmentedControlItem>
                  <SegmentedControlItem value="stdout">stdout</SegmentedControlItem>
                  <SegmentedControlItem value="stderr">stderr</SegmentedControlItem>
                </SegmentedControl>
              </div>
              <pre
                className="max-h-64 min-h-40 overflow-auto rounded-md border bg-card p-2.5 font-mono text-[11px] whitespace-pre-wrap text-foreground"
                data-testid="compute-job-log-output"
              >
                {logsQuery.data && logsQuery.data.lines.length > 0
                  ? logsQuery.data.lines.map(line => `[${line.stream}] ${line.text}`).join('\n')
                  : activeJob
                    ? (zh ? '当前日志流暂无输出。' : 'No log lines in selected stream.')
                    : (zh ? '选择左侧任意计算作业，或点击「运行示范质控 SQL 作业」查看实时日志流。' : 'Select a compute job or run the demo QC SQL job to inspect logs.')}
              </pre>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
