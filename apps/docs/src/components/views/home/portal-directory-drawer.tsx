import { useMemo, useState } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '@clinmesh/ui/components/drawer'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import {
  Tree,
  TreeItem,
  TreeItemIndicator,
  TreeItemLabel,
  visibleTreeRows,
  type TreeItemData,
} from '@clinmesh/ui/components/tree'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import ClockIcon from 'kubai-icons-react/line/icons/clock'
import FolderTreeIcon from 'kubai-icons-react/line/icons/folders'
import type {
  HomeNavTreeGroup,
  HomeNavTreeItem,
  HomePortalMetrics,
} from '../../../../scripts/extractors/extract-home.ts'
import { PortalLink } from '../../portal/portal-link.tsx'

export function getRiskBadgeMeta(risk: string): {
  readonly label: string
  readonly variant: 'secondary' | 'info' | 'destructive'
} {
  if (risk === 'high-risk-write' || risk === 'highRiskWrite') {
    return { label: '高危写 · 仅人工签批', variant: 'destructive' }
  }
  if (risk === 'write') {
    return { label: '写操作', variant: 'info' }
  }
  return { label: '只读', variant: 'secondary' }
}

export function PortalDocLinkCard({
  to,
  title,
  subtitle,
  minutes,
  badge,
}: {
  readonly to: string
  readonly title: string
  readonly subtitle?: string | undefined
  readonly minutes?: number | undefined
  readonly badge?: string | undefined
}): React.JSX.Element {
  return (
    <PortalLink
      className="group flex items-start justify-between gap-3 rounded-lg border border-border bg-card p-3 transition-colors hover:border-info/60 hover:bg-accent/25"
      to={to}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-foreground group-hover:text-info">{title}</span>
          {badge !== undefined ? <Badge variant="outline">{badge}</Badge> : null}
        </div>
        {subtitle !== undefined ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{subtitle}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2 pt-0.5 text-xs text-muted-foreground">
        {minutes !== undefined ? (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <ClockIcon aria-hidden="true" className="size-3" />
            {minutes} 分钟
          </span>
        ) : null}
        <ArrowUpRightIcon
          aria-hidden="true"
          className="size-4 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-info"
        />
      </div>
    </PortalLink>
  )
}

function buildNavTreeData(groups: readonly HomeNavTreeGroup[]): {
  readonly items: TreeItemData[]
  readonly itemMap: ReadonlyMap<string, HomeNavTreeItem>
} {
  const itemMap = new Map<string, HomeNavTreeItem>()
  const items: TreeItemData[] = groups.map(group => {
    const children: TreeItemData[] = group.items.map(entry => {
      const value = `page:${entry.url}`
      itemMap.set(value, entry)
      return { value, label: entry.title }
    })
    return {
      value: `nav:${group.nav}`,
      label: `${group.label} (${group.count})`,
      children,
    }
  })
  return { items, itemMap }
}

export function PortalDirectoryDrawer({
  navTree,
  metrics,
}: {
  readonly navTree: readonly HomeNavTreeGroup[]
  readonly metrics: HomePortalMetrics
}): React.JSX.Element {
  const { items, itemMap } = useMemo(() => buildNavTreeData(navTree), [navTree])
  const [expanded, setExpanded] = useState<string[]>(['nav:docs', 'nav:architecture'])
  const rows = useMemo(() => visibleTreeRows(items, expanded), [expanded, items])

  return (
    <Drawer>
      <DrawerTrigger
        aria-label={`打开全站文档目录树（共 ${metrics.totalPageCount} 页）`}
        render={<Button size="sm" type="button" variant="outline" />}
      >
        <FolderTreeIcon aria-hidden="true" className="size-3.5" />
        全站文档树（{metrics.totalPageCount}）
      </DrawerTrigger>
      <DrawerContent side="right">
        <DrawerHeader>
          <DrawerTitle>公开文档与交互门户目录</DrawerTitle>
          <DrawerDescription>
            白名单投影自 public-manifest.ts · {metrics.publicDocCount} 篇权威文档 + {metrics.interactiveViewCount} 个交互视图
          </DrawerDescription>
        </DrawerHeader>
        <ScrollArea className="min-h-0 flex-1 px-3 py-3">
          <Tree
            aria-label="ClinMesh 全站公开文档目录"
            expanded={expanded}
            expandOnPress
            items={items}
            onExpandedChange={setExpanded}
          >
            {rows.map(({ item, level }) => {
              const entry = itemMap.get(item.value)
              const isBranch = item.children !== undefined && item.children.length > 0
              return (
                <TreeItem
                  branch={isBranch}
                  className={level === 0 ? 'font-medium text-foreground' : 'pl-6'}
                  key={item.value}
                  value={item.value}
                >
                  {isBranch ? <TreeItemIndicator /> : null}
                  {entry !== undefined ? (
                    <PortalLink
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 py-0.5 text-xs text-foreground hover:text-info"
                      to={entry.url}
                    >
                      <span className="truncate">{entry.title}</span>
                      <span className="flex shrink-0 items-center gap-1">
                        {entry.kind === 'interactive' ? (
                          <Badge variant="info">交互</Badge>
                        ) : entry.status === 'planned' ? (
                          <Badge variant="warning">Planned</Badge>
                        ) : entry.readingMinutes !== undefined ? (
                          <span className="text-[11px] tabular-nums text-muted-foreground">
                            {entry.readingMinutes}m
                          </span>
                        ) : null}
                      </span>
                    </PortalLink>
                  ) : (
                    <TreeItemLabel className="text-xs font-semibold">{item.label}</TreeItemLabel>
                  )}
                </TreeItem>
              )
            })}
          </Tree>
        </ScrollArea>
      </DrawerContent>
    </Drawer>
  )
}
