import type { AnalyticsDatasetDescriptor } from '@clinmesh/contracts/analytics'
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
  FlaskConicalIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  Table2Icon,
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
import { AssetWorkbenchPanel, type AssetInspectorSection } from './asset-workbench-panel.tsx'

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

function natureBadgeVariant(nature: DataNature): 'success' | 'secondary' | 'outline' {
  if (nature === 'observed') return 'success'
  if (nature === 'reference') return 'secondary'
  return 'outline'
}

function natureLabel(nature: string, zh: boolean): string {
  switch (nature) {
    case 'observed':
      return zh ? '真实观测' : 'Observed'
    case 'reference':
      return zh ? '医学参考' : 'Reference'
    case 'mixed':
      return zh ? '混合数据' : 'Mixed'
    default:
      return zh ? '教学模拟' : 'Simulated'
  }
}

function classificationLabel(classification: DataClassification | string, zh: boolean): string {
  switch (classification) {
    case 'synthetic':
      return zh ? '纯合成数据' : 'Synthetic'
    case 'public-deidentified':
      return zh ? '公开脱敏' : 'Public De-identified'
    case 'controlled-deidentified':
      return zh ? '受控脱敏' : 'Controlled De-identified'
    case 'reference-licensed':
      return zh ? '授权参考' : 'Licensed Reference'
    default:
      return classification
  }
}

export function OverviewCatalogTab({
  advancedMode = false,
  initialInspectorSection = 'sample',
  locale,
  onLaunchResearchStudy,
  onOpenAssetInExplorer,
  onOpenAssetProfile,
  onOpenClinicalExports,
  onSelectDatasetKey,
  selectedDataset,
  session,
}: {
  readonly advancedMode?: boolean | undefined
  readonly initialInspectorSection?: AssetInspectorSection | undefined
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly selectedDataset?: AnalyticsDatasetDescriptor | undefined
  readonly onSelectDatasetKey?: ((datasetKey: string) => void) | undefined
  readonly onOpenAssetProfile: (assetId: string, version: string) => void
  readonly onOpenAssetInExplorer: (datasetKey: string) => void
  readonly onLaunchResearchStudy: (dataset: AnalyticsDatasetDescriptor) => void
  readonly onOpenClinicalExports: () => void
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
  const activeDataset = selectedDataset ?? explorableDatasets[0]
  const policyMode = policyQuery.data?.enforcementMode ?? 'advisory'

  const stats = useMemo(() => {
    const sourceList = isAdmin && allAssets.length > 0
      ? allAssets.map(a => resolveAssetNature(a))
      : explorableDatasets.map(d => d.nature)
    let observedCount = 0
    let simulatedCount = 0
    for (const nature of sourceList) {
      if (nature === 'observed') observedCount += 1
      else if (nature === 'simulated' || nature === 'mixed') simulatedCount += 1
    }
    return {
      totalAssets: isAdmin ? allAssets.length : explorableDatasets.length,
      observedCount,
      simulatedCount,
      explorableCount: explorableDatasets.length,
    }
  }, [allAssets, explorableDatasets, isAdmin])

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

  const filteredClinicianDatasets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return explorableDatasets.filter(ds => {
      if (natureFilter !== 'all' && ds.nature !== natureFilter) return false
      if (q.length === 0) return true
      return (
        ds.datasetKey.toLowerCase().includes(q)
        || ds.title.toLowerCase().includes(q)
        || (ds.description?.toLowerCase().includes(q) ?? false)
      )
    })
  }, [explorableDatasets, natureFilter, searchQuery])

  const adminColumns = useMemo<readonly DataTableColumn<DataStudioCatalogAsset>[]>(() => [
    {
      id: 'assetId',
      header: zh ? '资产名称 / 标识' : 'Asset / Version',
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
      header: zh ? '数据性质' : 'Data Nature',
      sortValue: row => resolveAssetNature(row),
      cell: row => {
        const nature = resolveAssetNature(row)
        return <Badge variant={natureBadgeVariant(nature)}>{natureLabel(nature, zh)}</Badge>
      },
    },
    {
      id: 'classification',
      header: zh ? '脱敏分级' : 'Classification',
      sortValue: row => row.manifest.classification,
      cell: row => (
        <Badge className="text-[10px]" variant="outline">
          {classificationLabel(row.manifest.classification, zh)}
        </Badge>
      ),
    },
    {
      id: 'actions',
      header: zh ? '操作流转' : 'Actions',
      cell: row => (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            onClick={() => onSelectDatasetKey?.(`${row.assetId}@${row.version}`)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Table2Icon aria-hidden="true" className="size-3" />
            <span>{zh ? '检视' : 'Inspect'}</span>
          </Button>
          <Button
            data-testid={`catalog-profile-btn-${row.assetId}`}
            onClick={() => onOpenAssetProfile(row.assetId, row.version)}
            size="xs"
            type="button"
            variant="outline"
          >
            <BarChart3Icon aria-hidden="true" className="size-3" />
            <span>{zh ? '质量体检' : 'Profile'}</span>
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
            <span>{zh ? '探索分析' : 'Explore'}</span>
          </Button>
        </div>
      ),
    },
  ], [onOpenAssetInExplorer, onOpenAssetProfile, onSelectDatasetKey, zh])

  const clinicianColumns = useMemo<readonly DataTableColumn<AnalyticsDatasetDescriptor>[]>(() => [
    {
      id: 'title',
      header: zh ? '数据集名称' : 'Dataset',
      sortValue: row => row.title,
      hideable: false,
      cell: row => (
        <div className="flex flex-col">
          <span className="font-medium text-foreground">{row.title}</span>
          <span className="font-mono text-[11px] text-muted-foreground">{row.datasetKey}</span>
        </div>
      ),
    },
    {
      id: 'nature',
      header: zh ? '数据性质' : 'Nature',
      sortValue: row => row.nature,
      cell: row => (
        <Badge variant={row.nature === 'observed' ? 'success' : 'secondary'}>
          {natureLabel(row.nature, zh)}
        </Badge>
      ),
    },
    {
      id: 'rows',
      header: zh ? '样本量' : 'Rows',
      sortValue: row => row.rowCountEstimate ?? 0,
      cell: row => (
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {row.rowCountEstimate !== undefined ? row.rowCountEstimate.toLocaleString() : '—'}
        </span>
      ),
    },
    {
      id: 'actions',
      header: zh ? '快速流转' : 'Actions',
      cell: row => (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            onClick={() => onSelectDatasetKey?.(row.datasetKey)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Table2Icon aria-hidden="true" className="size-3" />
            <span>{zh ? '样本与血缘' : 'Inspect'}</span>
          </Button>
          <Button
            onClick={() => onOpenAssetInExplorer(row.datasetKey)}
            size="xs"
            type="button"
            variant="secondary"
          >
            <CompassIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '探索与 Table 1' : 'Explore'}</span>
          </Button>
          <Button
            onClick={() => onLaunchResearchStudy(row)}
            size="xs"
            type="button"
            variant="outline"
          >
            <FlaskConicalIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '发起课题' : 'Start Study'}</span>
          </Button>
        </div>
      ),
    },
  ], [onLaunchResearchStudy, onOpenAssetInExplorer, onSelectDatasetKey, zh])

  return (
    <div className="flex flex-col gap-5" data-testid="data-studio-overview-tab">
      {/* Compact Data Governance Health Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-1.5">
            <CardDescription className="text-xs">
              {isAdmin ? (zh ? '已登记目录资产' : 'Catalog Assets') : (zh ? '可用临床科研数据集' : 'Available Datasets')}
            </CardDescription>
            <CardTitle className="text-2xl tabular-nums">{stats.totalAssets}</CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '统一挂载，开箱可预览与体检' : 'Ready for instant sample & quality checks'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-1.5">
            <CardDescription className="text-xs">{zh ? '真实观测 / 模拟隔离' : 'Observed / Simulated'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {stats.observedCount} / {stats.simulatedCount}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '教学模拟数据自动阻断进入科研' : 'Simulated data barred from observed studies'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-1.5">
            <CardDescription className="text-xs">{zh ? '合规外发策略门禁' : 'Policy Gateway Mode'}</CardDescription>
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldCheckIcon aria-hidden="true" className="size-4 text-info" />
              <Badge variant={policyMode === 'strict' ? 'default' : 'secondary'}>
                {policyMode}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>{policyMode === 'strict' ? (zh ? '受限外发硬拦截' : 'Strict egress block') : (zh ? '提醒审计模式' : 'Advisory audit')}</span>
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
                {policyMode === 'advisory' ? (zh ? '切严格模式' : 'Switch Strict') : (zh ? '切审计模式' : 'Switch Advisory')}
              </Button>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-1.5">
            <CardDescription className="text-xs">{zh ? '可交互探索表' : 'Explorable Tables'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{stats.explorableCount}</CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '支持样本预览、质量画像与 Table 1' : 'Sample preview, profiling & Table 1'}
          </CardContent>
        </Card>
      </div>

      {/* Error Alerts */}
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
          <AlertTitle>{zh ? '策略模式切换失败' : 'Policy Mode Update Failed'}</AlertTitle>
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

      {/* Databricks Unity Catalog Style Active Asset Workbench */}
      {activeDataset ? (
        <AssetWorkbenchPanel
          advancedMode={advancedMode}
          dataset={activeDataset}
          initialSection={initialInspectorSection}
          locale={locale}
          onLaunchResearchStudy={onLaunchResearchStudy}
          onOpenClinicalExports={onOpenClinicalExports}
          onOpenInExplorer={onOpenAssetInExplorer}
        />
      ) : null}

      {/* Unified Asset Registry Table (Admin full catalog / Clinician accessible datasets — ZERO empty desert!) */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm">
                {isAdmin
                  ? (zh ? '统一数据资产目录台账（Data Catalog）' : 'Unified Data Asset Catalog')
                  : (zh ? '全院授权可探索数据表清单' : 'Authorized Clinical & Research Datasets')}
              </CardTitle>
              <CardDescription className="text-xs">
                {isAdmin
                  ? (zh
                      ? '按数据性质与脱敏分级统一治理，支持一键扫描同步、字段质量体检或直接进入队列探索。'
                      : 'Manage catalog assets by Data Nature and Classification, sync local files, or jump to Profile / Explorer.')
                  : (zh
                      ? '点击任意数据集即可在上方检视真实脱敏样本、字段质量分布与数据血缘，或直接发起临床科研课题。'
                      : 'Select any dataset to inspect sample rows, quality distributions, and lineage, or launch a clinical study.')}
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
          {isAdmin ? (
            <DataTable
              ariaLabel={zh ? '统一数据资产目录' : 'Unified data asset catalog'}
              columns={adminColumns}
              emptyState={zh ? '当前筛选条件下暂无已登记资产。' : 'No catalog assets match your filter.'}
              getRowId={row => `${row.assetId}@${row.version}`}
              loading={assetsQuery.isLoading}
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
                      placeholder={zh ? '按资产名称、标识或分级搜索…' : 'Search by ID, title, classification…'}
                      value={searchQuery}
                    />
                  </div>
                  <SegmentedControl
                    aria-label={zh ? '按数据性质筛选' : 'Filter by Data Nature'}
                    onValueChange={val => {
                      if (isNatureFilter(val)) setNatureFilter(val)
                    }}
                    value={natureFilter}
                  >
                    <SegmentedControlItem value="all">{zh ? '全部' : 'All'}</SegmentedControlItem>
                    <SegmentedControlItem value="observed">{zh ? '真实观测' : 'Observed'}</SegmentedControlItem>
                    <SegmentedControlItem value="simulated">{zh ? '模拟' : 'Simulated'}</SegmentedControlItem>
                    <SegmentedControlItem value="reference">{zh ? '参考' : 'Reference'}</SegmentedControlItem>
                  </SegmentedControl>
                </>
              )}
            />
          ) : (
            <DataTable
              ariaLabel={zh ? '可用临床科研数据集' : 'Available clinical datasets'}
              columns={clinicianColumns}
              emptyState={zh ? '当前筛选条件下暂无数据集。' : 'No datasets match your filter.'}
              getRowId={row => row.datasetKey}
              loading={datasetsQuery.isLoading}
              loadingText={zh ? '正在加载数据集…' : 'Loading datasets…'}
              pageSize={10}
              rows={filteredClinicianDatasets}
              toolbarLeading={(
                <>
                  <div className="relative w-56">
                    <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      aria-label={zh ? '搜索可用数据集' : 'Search datasets'}
                      className="h-8 pl-8 text-xs"
                      onChange={e => setSearchQuery(e.currentTarget.value)}
                      placeholder={zh ? '搜索数据集名称或关键词…' : 'Search datasets…'}
                      value={searchQuery}
                    />
                  </div>
                  <SegmentedControl
                    aria-label={zh ? '按数据性质筛选' : 'Filter by Data Nature'}
                    onValueChange={val => {
                      if (isNatureFilter(val)) setNatureFilter(val)
                    }}
                    value={natureFilter}
                  >
                    <SegmentedControlItem value="all">{zh ? '全部' : 'All'}</SegmentedControlItem>
                    <SegmentedControlItem value="observed">{zh ? '真实观测' : 'Observed'}</SegmentedControlItem>
                    <SegmentedControlItem value="simulated">{zh ? '模拟队列' : 'Simulated'}</SegmentedControlItem>
                  </SegmentedControl>
                </>
              )}
            />
          )}
        </CardContent>
      </Card>
    </div>
  )
}
