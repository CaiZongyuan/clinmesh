import { Badge } from '@clinmesh/ui/components/badge'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import {
  ActivityIcon,
  CompassIcon,
  DatabaseIcon,
  FileArchiveIcon,
  HardDriveDownloadIcon,
  UsersIcon,
} from 'lucide-react'
import { useCallback, useState } from 'react'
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
  onNavigate: _onNavigate,
  session,
  virtualPatientsSlot,
}: DataStudioWorkspaceProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [activeTab, setActiveTab] = useState<DataStudioTab>(initialTab)
  const [explorerDatasetKey, setExplorerDatasetKey] = useState<string | undefined>(undefined)
  const [profileTarget, setProfileTarget] = useState<{
    readonly assetId: string
    readonly version: string
  } | null>(null)

  const handleOpenAssetProfile = useCallback((assetId: string, version: string) => {
    setProfileTarget({ assetId, version })
    setActiveTab('quality-jobs')
  }, [])

  const handleOpenAssetInExplorer = useCallback((datasetKey: string) => {
    setExplorerDatasetKey(datasetKey)
    setActiveTab('explorer')
  }, [])

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      data-testid="data-studio-workspace"
    >
      {/* Top Sub-Navigation Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-4 py-2 sm:px-6">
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
            <span>{zh ? '资产总览与目录' : 'Overview & Catalog'}</span>
          </SegmentedControlItem>
          <SegmentedControlItem data-testid="data-studio-tab-sources" value="sources">
            <HardDriveDownloadIcon aria-hidden="true" className="mr-1 inline size-3.5" />
            <span>{zh ? '数据源接入' : 'Sources'}</span>
          </SegmentedControlItem>
          <SegmentedControlItem data-testid="data-studio-tab-virtual-patients" value="virtual-patients">
            <UsersIcon aria-hidden="true" className="mr-1 inline size-3.5" />
            <span>{zh ? '虚拟患者与合成数据' : 'Virtual Patients'}</span>
          </SegmentedControlItem>
          <SegmentedControlItem data-testid="data-studio-tab-clinical-exports" value="clinical-exports">
            <FileArchiveIcon aria-hidden="true" className="mr-1 inline size-3.5" />
            <span>{zh ? '临床数据导出' : 'Clinical Exports'}</span>
          </SegmentedControlItem>
          <SegmentedControlItem data-testid="data-studio-tab-explorer" value="explorer">
            <CompassIcon aria-hidden="true" className="mr-1 inline size-3.5" />
            <span>{zh ? '多引擎数据探索对比' : 'Explorer'}</span>
          </SegmentedControlItem>
          <SegmentedControlItem data-testid="data-studio-tab-quality-jobs" value="quality-jobs">
            <ActivityIcon aria-hidden="true" className="mr-1 inline size-3.5" />
            <span>{zh ? '数据画像与计算作业' : 'Quality & Jobs'}</span>
          </SegmentedControlItem>
        </SegmentedControl>
        <Badge className="font-mono text-[11px]" variant="outline">
          {zh ? 'Zone 2 跨 Epoch 数据与分析域' : 'Zone 2 Cross-Epoch Data Studio'}
        </Badge>
      </div>

      {/* Main Content Area */}
      {activeTab === 'virtual-patients' ? (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
          data-testid="data-studio-virtual-patients-tab"
        >
          {virtualPatientsSlot}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mx-auto max-w-6xl pb-12">
            {activeTab === 'overview' ? (
              <OverviewCatalogTab
                locale={locale}
                onOpenAssetInExplorer={handleOpenAssetInExplorer}
                onOpenAssetProfile={handleOpenAssetProfile}
                session={session}
              />
            ) : activeTab === 'sources' ? (
              <SourcesTab locale={locale} session={session} />
            ) : activeTab === 'clinical-exports' ? (
              <ClinicalExportsTab locale={locale} session={session} />
            ) : activeTab === 'explorer' ? (
              <ExplorerTab
                initialDatasetKey={explorerDatasetKey}
                locale={locale}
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
      )}
    </div>
  )
}
