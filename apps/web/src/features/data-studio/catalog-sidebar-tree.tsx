import type { AnalyticsDatasetDescriptor } from '@clinmesh/contracts/analytics'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import {
  DatabaseIcon,
  FolderOpenIcon,
  LayersIcon,
  SearchIcon,
  Table2Icon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface CatalogSidebarTreeProps {
  readonly locale: WorkspaceLocale
  readonly datasets: readonly AnalyticsDatasetDescriptor[]
  readonly selectedDatasetKey: string | undefined
  readonly onSelectDataset: (dataset: AnalyticsDatasetDescriptor) => void
  readonly loading?: boolean | undefined
}

interface CatalogGroup {
  readonly id: 'observed' | 'live-his' | 'specialty'
  readonly labelZh: string
  readonly labelEn: string
  readonly schemaName: string
  readonly items: readonly AnalyticsDatasetDescriptor[]
}

function dotClassForNature(nature: string): string {
  if (nature === 'observed') return 'bg-success'
  if (nature === 'reference') return 'bg-info'
  return 'bg-warning'
}

/**
 * Databricks Unity Catalog–inspired hierarchical clinical dataset navigator.
 * Groups all clinician-accessible datasets into clear clinical schemas so doctors
 * and data analysts always have an immediate, non-empty asset tree.
 */
export function CatalogSidebarTree({
  locale,
  datasets,
  selectedDatasetKey,
  onSelectDataset,
  loading = false,
}: CatalogSidebarTreeProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [filterText, setFilterText] = useState('')

  const groups = useMemo<readonly CatalogGroup[]>(() => {
    const q = filterText.trim().toLowerCase()
    const filtered = datasets.filter(ds => {
      if (!q) return true
      return (
        ds.title.toLowerCase().includes(q)
        || ds.datasetKey.toLowerCase().includes(q)
        || (ds.description?.toLowerCase().includes(q) ?? false)
      )
    })

    const observed: AnalyticsDatasetDescriptor[] = []
    const liveHis: AnalyticsDatasetDescriptor[] = []
    const specialty: AnalyticsDatasetDescriptor[] = []

    for (const ds of filtered) {
      if (ds.nature === 'observed') {
        observed.push(ds)
      } else if (ds.datasetKey.startsWith('his_')) {
        liveHis.push(ds)
      } else {
        specialty.push(ds)
      }
    }

    return [
      {
        id: 'observed',
        labelZh: '真实脱敏科研库',
        labelEn: 'Observed Research',
        schemaName: 'observed_research',
        items: observed,
      },
      {
        id: 'live-his',
        labelZh: '本院实时临床视图',
        labelEn: 'Live HIS Views',
        schemaName: 'hospital_live_his',
        items: liveHis,
      },
      {
        id: 'specialty',
        labelZh: '专病与教学队列',
        labelEn: 'Specialty & Teaching',
        schemaName: 'specialty_cohorts',
        items: specialty,
      },
    ]
  }, [datasets, filterText])

  return (
    <aside
      aria-label={zh ? '数据资产目录树' : 'Unity Catalog Asset Tree'}
      className="flex w-full shrink-0 flex-col border-b border-border bg-card/40 lg:w-64 lg:border-r lg:border-b-0"
      data-testid="databricks-catalog-tree"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <LayersIcon aria-hidden="true" className="size-3.5 text-primary" />
          <span>{zh ? '数据目录树' : 'Catalog'}</span>
        </div>
        <Badge className="font-mono text-[10px] tabular-nums" variant="secondary">
          {datasets.length}
        </Badge>
      </div>

      <div className="border-b border-border/70 p-2.5">
        <div className="relative">
          <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label={zh ? '筛选目录数据集' : 'Filter catalog datasets'}
            className="h-7 pl-7 text-xs"
            data-testid="catalog-tree-search"
            onChange={e => setFilterText(e.currentTarget.value)}
            placeholder={zh ? '快速定位数据表…' : 'Filter tables…'}
            value={filterText}
          />
        </div>
      </div>

      <ScrollArea className="max-h-52 flex-1 lg:max-h-none">
        <div className="flex flex-col gap-3 p-2.5">
          {loading && datasets.length === 0 ? (
            <div className="px-2 py-4 text-center text-xs text-muted-foreground">
              {zh ? '正在加载目录…' : 'Loading catalog…'}
            </div>
          ) : groups.every(g => g.items.length === 0) ? (
            <div className="px-2 py-4 text-center text-xs text-muted-foreground">
              {zh ? '无匹配数据集' : 'No matching tables'}
            </div>
          ) : (
            groups.map(group => {
              if (group.items.length === 0) return null
              return (
                <div className="flex flex-col gap-1" key={group.id}>
                  <div className="flex items-center justify-between px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <FolderOpenIcon aria-hidden="true" className="size-3 text-info" />
                      <span>{zh ? group.labelZh : group.labelEn}</span>
                    </span>
                    <span className="font-mono text-[10px] tabular-nums">{group.items.length}</span>
                  </div>
                  <div className="flex flex-col gap-0.5 pl-1">
                    {group.items.map(ds => {
                      const active = ds.datasetKey === selectedDatasetKey
                      return (
                        <Button
                          className={`h-auto w-full justify-start gap-2 px-2 py-1.5 text-left ${
                            active
                              ? 'bg-primary/10 font-medium text-foreground'
                              : 'font-normal text-muted-foreground hover:text-foreground'
                          }`}
                          data-testid={`catalog-tree-item-${ds.datasetKey}`}
                          key={ds.datasetKey}
                          onClick={() => onSelectDataset(ds)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          <span
                            aria-hidden="true"
                            className={`size-1.5 shrink-0 rounded-full ${dotClassForNature(ds.nature)}`}
                          />
                          <Table2Icon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                          <span className="min-w-0 flex-1 truncate text-xs">{ds.title}</span>
                          {ds.rowCountEstimate !== undefined ? (
                            <span className="shrink-0 font-mono text-[10px] tabular-nums opacity-70">
                              {ds.rowCountEstimate >= 1000
                                ? `${(ds.rowCountEstimate / 1000).toFixed(ds.rowCountEstimate >= 10000 ? 0 : 1)}k`
                                : ds.rowCountEstimate}
                            </span>
                          ) : null}
                        </Button>
                      )
                    })}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </ScrollArea>

      <div className="hidden border-t border-border/70 px-3 py-2 text-[10px] text-muted-foreground lg:flex lg:items-center lg:justify-between">
        <span className="inline-flex items-center gap-1">
          <DatabaseIcon aria-hidden="true" className="size-3 text-primary" />
          <span>clinmesh_lake</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-success" />
            {zh ? '真实' : 'Obs'}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-warning" />
            {zh ? '模拟' : 'Sim'}
          </span>
        </span>
      </div>
    </aside>
  )
}
