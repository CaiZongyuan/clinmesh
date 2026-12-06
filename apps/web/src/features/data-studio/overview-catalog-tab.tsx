import type { DataClassification } from '@clinmesh/contracts/data-foundation'
import type { DataNature, PolicyEnforcementMode } from '@clinmesh/contracts/data-policy'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { DataTable, type DataTableColumn } from '@clinmesh/ui/components/data-table'
import { Input } from '@clinmesh/ui/components/input'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BarChart3Icon,
  CircleAlertIcon,
  CompassIcon,
  DatabaseIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  dataStudioQueryKeys,
  getWorkspaceDataPolicy,
  listAnalyticsDatasets,
  listCatalogAssets,
  syncDataCatalog,
  updateWorkspaceDataPolicy,
  type DataStudioCatalogAsset,
} from './api.ts'

type NatureFilter = 'all' | DataNature

function isNatureFilter(value: string | null): value is NatureFilter {
  return value === 'all' || value === 'observed' || value === 'mixed' || value === 'simulated' || value === 'reference'
}

function resolveAssetNature(asset: DataStudioCatalogAsset): DataNature {
  if (asset.manifest.nature !== undefined) return asset.manifest.nature
  if (asset.manifest.origin === 'reference-standard') return 'reference'
  if (asset.manifest.origin === 'open-dataset' || asset.manifest.origin === 'deidentified-real') return 'observed'
  return 'simulated'
}

function natureBadgeVariant(nature: DataNature): 'default' | 'secondary' | 'outline' {
  if (nature === 'observed') return 'default'
  if (nature === 'reference') return 'secondary'
  return 'outline'
}

function classificationLabel(classification: DataClassification, zh: boolean): string {
  switch (classification) {
    case 'synthetic':
      return zh ? '合成 (synthetic)' : 'synthetic'
    case 'public-deidentified':
      return zh ? '公开脱敏 (public-deidentified)' : 'public-deidentified'
    case 'controlled-deidentified':
      return zh ? '受控脱敏 (controlled-deidentified)' : 'controlled-deidentified'
    case 'reference-licensed':
      return zh ? '授权参考 (reference-licensed)' : 'reference-licensed'
  }
}

export function OverviewCatalogTab({
  locale,
  onOpenAssetInExplorer,
  onOpenAssetProfile,
  session,
}: {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly onOpenAssetProfile: (assetId: string, version: string) => void
  readonly onOpenAssetInExplorer: (datasetKey: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const queryClient = useQueryClient()

  const [searchQuery, setSearchQuery] = useState('')
  const [natureFilter, setNatureFilter] = useState<NatureFilter>('all')

  const assetsQuery = useQuery({
    queryKey: dataStudioQueryKeys.catalogAssets(session.actor.workspaceId),
    enabled: isAdmin,
    queryFn: ({ signal }) => listCatalogAssets(undefined, signal),
  })

  const policyQuery = useQuery({
    queryKey: dataStudioQueryKeys.policy(session.actor.workspaceId),
    queryFn: ({ signal }) => getWorkspaceDataPolicy(10, signal),
  })

  const datasetsQuery = useQuery({
    queryKey: dataStudioQueryKeys.analyticsDatasets(session.actor.workspaceId, session.actor.epoch),
    queryFn: ({ signal }) => listAnalyticsDatasets(signal),
  })

  const syncMutation = useMutation({
    mutationFn: () => syncDataCatalog(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.catalogAssets(session.actor.workspaceId),
      })
    },
  })

  const policyMutation = useMutation({
    mutationFn: (mode: PolicyEnforcementMode) => updateWorkspaceDataPolicy(mode),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.policy(session.actor.workspaceId),
      })
    },
  })

  const allAssets = assetsQuery.data?.items ?? []
  const explorableDatasets = datasetsQuery.data?.datasets ?? []
  const policyMode = policyQuery.data?.enforcementMode ?? 'advisory'

  const stats = useMemo(() => {
    let observedCount = 0
    let simulatedCount = 0
    for (const asset of allAssets) {
      const nature = resolveAssetNature(asset)
      if (nature === 'observed') observedCount += 1
      else if (nature === 'simulated' || nature === 'mixed') simulatedCount += 1
    }
    return {
      totalAssets: allAssets.length,
      observedCount,
      simulatedCount,
      explorableCount: explorableDatasets.length,
    }
  }, [allAssets, explorableDatasets.length])

  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return allAssets.filter(asset => {
      const nature = resolveAssetNature(asset)
      if (natureFilter !== 'all' && nature !== natureFilter) return false
      if (q.length === 0) return true
      return (
        asset.assetId.toLowerCase().includes(q)
        || asset.manifest.title.toLowerCase().includes(q)
        || asset.manifest.classification.toLowerCase().includes(q)
        || asset.manifest.packKind.toLowerCase().includes(q)
      )
    })
  }, [allAssets, natureFilter, searchQuery])

  const columns = useMemo<readonly DataTableColumn<DataStudioCatalogAsset>[]>(() => [
    {
      id: 'assetId',
      header: zh ? '资产 ID / 版本' : 'Asset / Version',
      sortValue: row => row.assetId,
      hideable: false,
      cell: row => (
        <div className="flex flex-col">
          <span className="font-medium text-foreground">{row.manifest.title}</span>
          <span className="font-mono text-[11px] text-muted-foreground">
            {row.assetId}@{row.version} · {row.manifest.storage.format}
          </span>
        </div>
      ),
    },
    {
      id: 'nature',
      header: 'Data Nature',
      sortValue: row => resolveAssetNature(row),
      cell: row => {
        const nature = resolveAssetNature(row)
        return <Badge variant={natureBadgeVariant(nature)}>{nature}</Badge>
      },
    },
    {
      id: 'classification',
      header: 'Classification',
      sortValue: row => row.manifest.classification,
      cell: row => (
        <Badge className="font-mono text-[10px]" variant="outline">
          {classificationLabel(row.manifest.classification, zh)}
        </Badge>
      ),
    },
    {
      id: 'packKind',
      header: zh ? '类型' : 'Pack Kind',
      sortValue: row => row.manifest.packKind,
      cellClassName: 'font-mono text-xs text-muted-foreground',
      cell: row => row.manifest.packKind,
    },
    {
      id: 'actions',
      header: zh ? '快捷流转' : 'Actions',
      cell: row => (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            data-testid={`catalog-profile-btn-${row.assetId}`}
            onClick={() => onOpenAssetProfile(row.assetId, row.version)}
            size="xs"
            type="button"
            variant="outline"
          >
            <BarChart3Icon aria-hidden="true" className="size-3" />
            <span>{zh ? '查看画像' : 'Profile'}</span>
          </Button>
          <Button
            data-asset-version={row.version}
            data-testid={`catalog-explore-btn-${row.assetId}`}
            onClick={() => onOpenAssetInExplorer(`${row.assetId}@${row.version}`)}
            size="xs"
            type="button"
            variant="secondary"
          >
            <CompassIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '在 Explorer 中打开' : 'Open in Explorer'}</span>
          </Button>
        </div>
      ),
    },
  ], [onOpenAssetInExplorer, onOpenAssetProfile, zh])

  return (
    <div className="flex flex-col gap-4" data-testid="data-studio-overview-tab">
      {/* KPI Summary Row */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? '已登记目录资产' : 'Registered Assets'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{stats.totalAssets}</CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '跨 Epoch 不可变 Data Catalog' : 'Cross-epoch immutable Data Catalog'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? 'Policy 网关模式' : 'Policy Gateway Mode'}</CardDescription>
            <CardTitle className="flex items-center gap-2 text-lg">
              <ShieldCheckIcon aria-hidden="true" className="size-4 text-info" />
              <Badge variant={policyMode === 'strict' ? 'default' : 'secondary'}>
                {policyMode}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>{policyMode === 'strict' ? (zh ? '受限外发硬拦截' : 'Strict egress block') : (zh ? '标徽 + 审计不阻塞' : 'Advisory + audit')}</span>
            {isAdmin ? (
              <Button
                data-agent-confirm=""
                data-testid="policy-toggle-btn"
                disabled={policyMutation.isPending}
                onClick={() => policyMutation.mutate(policyMode === 'advisory' ? 'strict' : 'advisory')}
                size="xs"
                type="button"
                variant="outline"
              >
                {policyMode === 'advisory' ? (zh ? '切 Strict' : 'Switch Strict') : (zh ? '切 Advisory' : 'Switch Advisory')}
              </Button>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? '真实观测 vs 模拟资产' : 'Observed vs Simulated'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {stats.observedCount} / {stats.simulatedCount}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '严禁模拟数据静默流入真实科研' : 'Simulated data barred from observed-only studies'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? '可探索数据集' : 'Explorable Datasets'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{stats.explorableCount}</CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '统一挂载于 Analytics Gateway' : 'Available in 4-engine Analytics Explorer'}
          </CardContent>
        </Card>
      </div>

      {!isAdmin ? (
        <Alert>
          <DatabaseIcon aria-hidden="true" />
          <AlertTitle>{zh ? '当前岗位仅可查看共享探索数据集' : 'Catalog management requires Administrator role'}</AlertTitle>
          <AlertDescription className="text-xs">
            {zh
              ? '目录资产注册、数据源接入与 Policy 模式切换需要管理员岗位。您仍可直接在「多引擎数据探索对比」中浏览共享观测数据集，或在「临床数据导出」查看授权导出包。'
              : 'Catalog administration requires the administrator role. You can still explore shared datasets in Explorer and inspect authorized clinical exports.'}
          </AlertDescription>
        </Alert>
      ) : null}

      {assetsQuery.isError ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '目录资产加载失败' : 'Failed to Load Catalog Assets'}</AlertTitle>
          <AlertDescription className="text-xs">
            {assetsQuery.error instanceof Error ? assetsQuery.error.message : String(assetsQuery.error)}
          </AlertDescription>
        </Alert>
      ) : null}

      {policyMutation.isError ? (
        <Alert data-testid="policy-update-error" variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? 'Policy 模式切换失败' : 'Policy Mode Update Failed'}</AlertTitle>
          <AlertDescription className="text-xs">
            {policyMutation.error instanceof Error ? policyMutation.error.message : String(policyMutation.error)}
          </AlertDescription>
        </Alert>
      ) : null}

      {syncMutation.isError ? (
        <Alert data-testid="catalog-sync-error" variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '目录同步失败' : 'Catalog Sync Failed'}</AlertTitle>
          <AlertDescription className="text-xs">
            {syncMutation.error instanceof Error ? syncMutation.error.message : String(syncMutation.error)}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Interactive Asset Catalog */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm">{zh ? '统一数据资产目录（Data Catalog）' : 'Unified Data Asset Catalog'}</CardTitle>
              <CardDescription className="text-xs">
                {zh
                  ? '查看资产 Data Nature、Classification、存储格式，并一键跳转至 DuckDB 数据画像或多引擎 Explorer。'
                  : 'Inspect Data Nature, Classification, and storage format, then jump directly to Data Profiler or Explorer.'}
              </CardDescription>
            </div>
            {isAdmin ? (
              <Button
                data-testid="catalog-sync-btn"
                disabled={syncMutation.isPending}
                onClick={() => syncMutation.mutate()}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                <span>{syncMutation.isPending ? (zh ? '同步中…' : 'Syncing…') : (zh ? '扫描同步目录' : 'Sync Catalog')}</span>
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          <DataTable
            ariaLabel={zh ? '统一数据资产目录' : 'Unified data asset catalog'}
            columns={columns}
            emptyState={isAdmin
              ? (zh ? '当前筛选条件下暂无已登记资产。' : 'No catalog assets match your filter.')
              : (zh ? '请切换至管理员岗位查看完整目录资产。' : 'Switch to administrator role to manage catalog assets.')}
            getRowId={row => `${row.assetId}@${row.version}`}
            loading={isAdmin && assetsQuery.isLoading}
            loadingText={zh ? '正在加载目录资产…' : 'Loading catalog assets…'}
            pageSize={10}
            rows={filteredAssets}
            toolbarLeading={(
              <>
                <div className="relative w-56">
                  <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    aria-label={zh ? '搜索目录资产' : 'Search catalog assets'}
                    className="h-8 pl-8 text-xs"
                    onChange={e => setSearchQuery(e.currentTarget.value)}
                    placeholder={zh ? '按资产 ID、标题或分级搜索…' : 'Search by ID, title, classification…'}
                    value={searchQuery}
                  />
                </div>
                <SegmentedControl
                  aria-label={zh ? '按 Data Nature 筛选' : 'Filter by Data Nature'}
                  onValueChange={val => {
                    if (isNatureFilter(val)) setNatureFilter(val)
                  }}
                  value={natureFilter}
                >
                  <SegmentedControlItem value="all">{zh ? '全部' : 'All'}</SegmentedControlItem>
                  <SegmentedControlItem value="observed">observed</SegmentedControlItem>
                  <SegmentedControlItem value="mixed">mixed</SegmentedControlItem>
                  <SegmentedControlItem value="simulated">simulated</SegmentedControlItem>
                  <SegmentedControlItem value="reference">reference</SegmentedControlItem>
                </SegmentedControl>
              </>
            )}
          />
        </CardContent>
      </Card>
    </div>
  )
}
