import type {
  AnalyticsDatasetDescriptor,
  AnalyticsEngineKind,
  ExplorerGeneratedViewSpec,
} from '@clinmesh/contracts/analytics'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { useQuery } from '@tanstack/react-query'
import {
  ActivityIcon,
  CompassIcon,
  DatabaseIcon,
  FileArchiveIcon,
  HardDriveDownloadIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  UsersIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import { dataStudioQueryKeys, listAnalyticsDatasets } from './api.ts'
import type { AssetInspectorSection } from './asset-workbench-panel.tsx'
import { CatalogSidebarTree } from './catalog-sidebar-tree.tsx'
import { ClinicalExportsTab } from './clinical-exports-tab.tsx'
import { ExplorerTab } from './explorer-tab.tsx'
import { OverviewCatalogTab } from './overview-catalog-tab.tsx'
import { QualityJobsTab } from './quality-jobs-tab.tsx'
import { SourcesTab } from './sources-tab.tsx'
import { DATA_STUDIO_TABS, type DataStudioTab, type DataStudioWorkspaceProps } from './types.ts'

function isDataStudioTab(value: string | null): value is DataStudioTab {
  return value !== null && DATA_STUDIO_TABS.some(tab => tab === value)
}

export function DataStudioWorkspace({
  initialTab = 'overview',
  locale,
  onNavigate,
  session,
  virtualPatientsSlot,
}: DataStudioWorkspaceProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const experienceMode = useSpaceNavigationStore(state => state.experienceMode)
  const pendingDataStudioTarget = useSpaceNavigationStore(state => state.pendingDataStudioTarget)
  const consumePendingDataStudioTarget = useSpaceNavigationStore(state => state.consumePendingDataStudioTarget)
  const setPendingResearchStudySeed = useSpaceNavigationStore(state => state.setPendingResearchStudySeed)
  const reportSpaceView = useSpaceNavigationStore(state => state.reportSpaceView)
  const advancedMode = experienceMode === 'advanced'

  const [activeTab, setActiveTab] = useState<DataStudioTab>(initialTab)
  const [selectedDatasetKey, setSelectedDatasetKey] = useState<string | undefined>(undefined)
  const [inspectorSection, setInspectorSection] = useState<AssetInspectorSection>('sample')
  const [catalogTreeOpen, setCatalogTreeOpen] = useState(true)
  const [pendingExplorerHandoff, setPendingExplorerHandoff] = useState<{
    readonly engine?: AnalyticsEngineKind | undefined
    readonly viewSpec?: ExplorerGeneratedViewSpec | null | undefined
  } | null>(null)
  const [profileTarget, setProfileTarget] = useState<{
    readonly assetId: string
    readonly version: string
  } | null>(null)

  const datasetsQuery = useQuery({
    queryKey: dataStudioQueryKeys.analyticsDatasets(session.actor.workspaceId, session.actor.epoch),
    queryFn: ({ signal }) => listAnalyticsDatasets(signal),
  })

  const datasets = datasetsQuery.data?.datasets ?? []

  // Consume cross-space handoffs (e.g. from Research Projects Studio or Agent ui_open_space -> Data Studio)
  useEffect(() => {
    if (!pendingDataStudioTarget) return
    const target = consumePendingDataStudioTarget()
    if (!target) return
    if (target.datasetKey) {
      setSelectedDatasetKey(target.datasetKey)
    }
    if (target.explorerEngine || target.explorerViewSpec) {
      setPendingExplorerHandoff({
        engine: target.explorerEngine,
        viewSpec: target.explorerViewSpec ?? null,
      })
    }
    if (target.tab === 'explore' || target.tab === 'explorer') {
      setActiveTab('explorer')
    } else if (target.tab === 'quality-jobs' || target.tab === 'clinical-exports' || target.tab === 'sources' || target.tab === 'virtual-patients') {
      setActiveTab(target.tab)
    } else if (target.tab === 'schema') {
      setActiveTab('overview')
      setInspectorSection('schema')
    } else if (target.tab === 'lineage') {
      setActiveTab('overview')
      setInspectorSection('lineage')
    } else if (target.tab === 'governance') {
      setActiveTab('overview')
      setInspectorSection('governance')
    } else if (target.explorerEngine || target.explorerViewSpec) {
      setActiveTab('explorer')
    } else {
      setActiveTab('overview')
      setInspectorSection(target.inspectorSection ?? 'sample')
    }
  }, [pendingDataStudioTarget, consumePendingDataStudioTarget])

  const selectedDataset = useMemo<AnalyticsDatasetDescriptor | undefined>(() => {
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
      activeTab,
      availableTabs: [
        { value: 'overview', label: zh ? '数据目录与资产' : 'Catalog & Assets', active: activeTab === 'overview' },
        { value: 'explorer', label: zh ? '队列探索与 Table 1' : 'Explore & Table 1', active: activeTab === 'explorer' },
        { value: 'quality-jobs', label: zh ? '质量体检与作业' : 'Quality & Jobs', active: activeTab === 'quality-jobs' },
        { value: 'clinical-exports', label: zh ? '脱敏导出' : 'Clinical Exports', active: activeTab === 'clinical-exports' },
        { value: 'sources', label: zh ? '数据源接入' : 'Sources', active: activeTab === 'sources' },
        { value: 'virtual-patients', label: zh ? '虚拟患者与合成' : 'Virtual Patients', active: activeTab === 'virtual-patients' },
      ],
      entities: {
        datasetKey: selectedDataset?.datasetKey ?? selectedDatasetKey ?? null,
        inspectorSection,
      },
    })
  }, [activeTab, inspectorSection, reportSpaceView, selectedDataset?.datasetKey, selectedDatasetKey, zh])

  const handleSelectCatalogDataset = useCallback((dataset: AnalyticsDatasetDescriptor) => {
    setSelectedDatasetKey(dataset.datasetKey)
    if (activeTab !== 'overview' && activeTab !== 'explorer') {
      setActiveTab('overview')
    }
  }, [activeTab])

  const handleOpenAssetProfile = useCallback((assetId: string, version: string) => {
    setProfileTarget({ assetId, version })
    setActiveTab('quality-jobs')
  }, [])

  const handleOpenAssetInExplorer = useCallback((datasetKey: string) => {
    setSelectedDatasetKey(datasetKey)
    setActiveTab('explorer')
  }, [])

  const handleLaunchResearchStudy = useCallback((dataset: AnalyticsDatasetDescriptor) => {
    setPendingResearchStudySeed({
      datasetKey: dataset.datasetKey,
      datasetTitle: dataset.title,
      assetId: dataset.assetId ?? dataset.datasetKey,
      assetVersion: dataset.version ?? '1.0.0',
    })
    onNavigate('/research')
  }, [onNavigate, setPendingResearchStudySeed])

  const handleOpenClinicalExports = useCallback(() => {
    setActiveTab('clinical-exports')
  }, [])

  const showCatalogTree = catalogTreeOpen && activeTab !== 'virtual-patients'

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      data-testid="data-studio-workspace"
    >
      {/* Top Sub-Navigation Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-4 py-2 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          {activeTab !== 'virtual-patients' ? (
            <Button
              aria-label={catalogTreeOpen ? (zh ? '收起数据目录树' : 'Hide catalog tree') : (zh ? '展开数据目录树' : 'Show catalog tree')}
              data-testid="toggle-catalog-tree-btn"
              onClick={() => setCatalogTreeOpen(prev => !prev)}
              size="icon-sm"
              title={catalogTreeOpen ? (zh ? '收起数据目录树' : 'Hide catalog tree') : (zh ? '展开数据目录树' : 'Show catalog tree')}
              type="button"
              variant="ghost"
            >
              {catalogTreeOpen ? (
                <PanelLeftCloseIcon aria-hidden="true" className="size-4" />
              ) : (
                <PanelLeftOpenIcon aria-hidden="true" className="size-4" />
              )}
            </Button>
          ) : null}

          <SegmentedControl
            aria-label={zh ? '数据工作室子导航' : 'Data Studio sections'}
            data-testid="data-studio-subnav"
            onValueChange={val => {
              if (isDataStudioTab(val)) setActiveTab(val)
            }}
            value={activeTab}
          >
            <SegmentedControlItem data-testid="data-studio-tab-overview" value="overview">
              <DatabaseIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '数据目录与资产' : 'Catalog & Assets'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="data-studio-tab-explorer" value="explorer">
              <CompassIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '队列探索与 Table 1' : 'Explore & Table 1'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="data-studio-tab-quality-jobs" value="quality-jobs">
              <ActivityIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '质量体检与作业' : 'Quality & Jobs'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="data-studio-tab-clinical-exports" value="clinical-exports">
              <FileArchiveIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '脱敏导出' : 'Clinical Exports'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="data-studio-tab-sources" value="sources">
              <HardDriveDownloadIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '数据源接入' : 'Sources'}</span>
            </SegmentedControlItem>
            <SegmentedControlItem data-testid="data-studio-tab-virtual-patients" value="virtual-patients">
              <UsersIcon aria-hidden="true" className="mr-1 inline size-3.5" />
              <span>{zh ? '虚拟患者与合成' : 'Virtual Patients'}</span>
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        <Badge className="text-[11px]" variant="outline">
          {advancedMode
            ? (zh ? 'Zone 2 跨 Epoch 数据湖 · 高级模式' : 'Zone 2 Data Lake · Advanced')
            : (zh ? '脱敏科研数据工作台' : 'De-identified Data Workbench')}
        </Badge>
      </div>

      {/* Main Content Area: Persistent Unity Catalog Tree + Active Workbench */}
      {activeTab === 'virtual-patients' ? (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
          data-testid="data-studio-virtual-patients-tab"
        >
          {virtualPatientsSlot}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
          {showCatalogTree ? (
            <CatalogSidebarTree
              datasets={datasets}
              loading={datasetsQuery.isLoading}
              locale={locale}
              onSelectDataset={handleSelectCatalogDataset}
              selectedDatasetKey={selectedDataset?.datasetKey}
            />
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
            <div className="mx-auto max-w-6xl pb-12">
              {activeTab === 'overview' ? (
                <OverviewCatalogTab
                  advancedMode={advancedMode}
                  initialInspectorSection={inspectorSection}
                  locale={locale}
                  onLaunchResearchStudy={handleLaunchResearchStudy}
                  onOpenAssetInExplorer={handleOpenAssetInExplorer}
                  onOpenAssetProfile={handleOpenAssetProfile}
                  onOpenClinicalExports={handleOpenClinicalExports}
                  onSelectDatasetKey={setSelectedDatasetKey}
                  selectedDataset={selectedDataset}
                  session={session}
                />
              ) : activeTab === 'sources' ? (
                <SourcesTab locale={locale} session={session} />
              ) : activeTab === 'clinical-exports' ? (
                <ClinicalExportsTab locale={locale} session={session} />
              ) : activeTab === 'explorer' ? (
                <ExplorerTab
                  advancedMode={advancedMode}
                  initialDatasetKey={selectedDataset?.datasetKey}
                  initialEngine={pendingExplorerHandoff?.engine}
                  initialViewSpec={pendingExplorerHandoff?.viewSpec}
                  locale={locale}
                  onConsumeHandoff={() => setPendingExplorerHandoff(null)}
                  onSelectDatasetKey={setSelectedDatasetKey}
                  session={session}
                />
              ) : (
                <QualityJobsTab
                  initialAssetId={profileTarget?.assetId}
                  initialAssetVersion={profileTarget?.version}
                  locale={locale}
                  session={session}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
