import { useMemo, useState } from 'react'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import {
  Tree,
  TreeGroup,
  TreeItem,
  TreeItemIndicator,
  TreeItemLabel,
  type TreeItemData,
} from '@clinmesh/ui/components/tree'
import FolderIcon from 'kubai-icons-react/line/icons/folder'
import FolderOpenIcon from 'kubai-icons-react/line/icons/folder-open'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import XIcon from 'kubai-icons-react/line/icons/x'
import type {
  HubEntityKind,
  HubEntityRecord,
} from '../../../../scripts/extractors/extract-entities.ts'
import {
  EntityIcon,
  HUB_ENTITY_KIND_META,
  HUB_ENTITY_KIND_ORDER,
  parseHubSearchQuery,
  type EntityHubGraphIndex,
} from './hub-meta.tsx'

const TREE_GROUPS: readonly {
  readonly id: string
  readonly label: string
  readonly kinds: readonly HubEntityKind[]
}[] = [
  { id: 'layer-business', label: '业务本体与规则', kinds: ['object', 'action', 'rule'] },
  { id: 'layer-glossary', label: '四上下文领域术语', kinds: ['term'] },
  { id: 'layer-tech', label: '契约操作与代码模块', kinds: ['operation', 'module'] },
  { id: 'layer-knowledge', label: '架构决策与公开文档', kinds: ['adr', 'doc'] },
]

const DEFAULT_EXPANDED_IDS: readonly string[] = [
  'layer-business',
  'kind:object',
  'layer-glossary',
  'kind:term',
  'layer-tech',
  'kind:module',
]

const DEFAULT_VISIBLE_PER_KIND = 16

export interface EntitySidebarTreeProps {
  readonly entities: readonly HubEntityRecord[]
  readonly totalEntities: number
  readonly currentId: string
  readonly graph: EntityHubGraphIndex
  readonly onSelectEntity: (entityId: string) => void
}

export function EntitySidebarTree({
  entities,
  totalEntities,
  currentId,
  graph,
  onSelectEntity,
}: EntitySidebarTreeProps): React.JSX.Element {
  const [search, setSearch] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | HubEntityKind>('all')
  const [expanded, setExpanded] = useState<string[]>([...DEFAULT_EXPANDED_IDS])
  const [expandedKinds, setExpandedKinds] = useState<Readonly<Partial<Record<HubEntityKind, boolean>>>>({})

  const parsedQuery = useMemo(() => parseHubSearchQuery(search), [search])
  const effectiveKindFilter = parsedQuery.prefixKind ?? kindFilter

  // Base text-matched counts per kind (used for kind filter chip badges)
  const textMatchedByKind = useMemo(() => {
    const q = parsedQuery.text
    const map = new Map<HubEntityKind, HubEntityRecord[]>()
    for (const kind of HUB_ENTITY_KIND_ORDER) map.set(kind, [])

    for (const entity of entities) {
      if (
        q !== ''
        && !entity.title.toLowerCase().includes(q)
        && !entity.id.toLowerCase().includes(q)
        && !(entity.subtitle?.toLowerCase().includes(q) ?? false)
        && !(entity.domain?.toLowerCase().includes(q) ?? false)
        && !entity.badges.some(badge => badge.toLowerCase().includes(q))
        && !(entity.keywords?.some(kw => kw.toLowerCase().includes(q)) ?? false)
        && !(entity.detail !== undefined && Object.values(entity.detail).some(val => (
          Array.isArray(val)
            ? val.some(item => typeof item === 'string' && item.toLowerCase().includes(q))
            : typeof val === 'string' && val.toLowerCase().includes(q)
        )))
        && !entity.summary.toLowerCase().includes(q)
      ) {
        continue
      }
      map.get(entity.kind)?.push(entity)
    }

    for (const list of map.values()) {
      list.sort(
        (a, b) =>
          (graph.degreeById.get(b.id)?.total ?? 0) - (graph.degreeById.get(a.id)?.total ?? 0)
          || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
    }
    return map
  }, [entities, graph.degreeById, parsedQuery.text])

  const filteredByKind = useMemo(() => {
    const map = new Map<HubEntityKind, readonly HubEntityRecord[]>()
    for (const kind of HUB_ENTITY_KIND_ORDER) {
      if (effectiveKindFilter !== 'all' && kind !== effectiveKindFilter) {
        map.set(kind, [])
      } else {
        map.set(kind, textMatchedByKind.get(kind) ?? [])
      }
    }
    return map
  }, [effectiveKindFilter, textMatchedByKind])

  const matchedTotal = useMemo(() => {
    let sum = 0
    for (const list of filteredByKind.values()) sum += list.length
    return sum
  }, [filteredByKind])

  const isFilteredMode = search.trim() !== '' || effectiveKindFilter !== 'all'

  const { treeItems, allBranchIds, visibleGroups } = useMemo(() => {
    const branchIds: string[] = []
    const items: TreeItemData[] = []
    const groups: {
      readonly id: string
      readonly label: string
      readonly kindBuckets: readonly {
        readonly kind: HubEntityKind
        readonly all: readonly HubEntityRecord[]
        readonly visible: readonly HubEntityRecord[]
      }[]
    }[] = []

    for (const group of TREE_GROUPS) {
      const kindBuckets: {
        readonly kind: HubEntityKind
        readonly all: readonly HubEntityRecord[]
        readonly visible: readonly HubEntityRecord[]
      }[] = []
      const groupChildren: TreeItemData[] = []

      for (const kind of group.kinds) {
        const all = filteredByKind.get(kind) ?? []
        if (all.length === 0) continue
        const showAll = isFilteredMode || expandedKinds[kind] === true
        const visible = showAll ? all : all.slice(0, DEFAULT_VISIBLE_PER_KIND)
        const kindNodeId = `kind:${kind}`
        branchIds.push(kindNodeId)
        kindBuckets.push({ kind, all, visible })
        groupChildren.push({
          value: kindNodeId,
          label: HUB_ENTITY_KIND_META[kind].label,
          children: visible.map(entity => ({
            value: entity.id,
            label: entity.title,
          })),
        })
      }

      if (kindBuckets.length === 0) continue
      branchIds.push(group.id)
      groups.push({ id: group.id, label: group.label, kindBuckets })
      items.push({
        value: group.id,
        label: group.label,
        children: groupChildren,
      })
    }

    return { treeItems: items, allBranchIds: branchIds, visibleGroups: groups }
  }, [expandedKinds, filteredByKind, isFilteredMode])

  const effectiveExpanded = isFilteredMode ? allBranchIds : expanded

  return (
    <Card className="h-fit xl:sticky xl:top-20" size="sm">
      <CardHeader className="border-b border-border pb-3">
        <CardTitle className="flex items-center justify-between text-xs font-semibold">
          <span className="inline-flex items-center gap-1.5">
            <LayersIcon aria-hidden="true" className="size-3.5 text-info" />
            全域实体索引树
          </span>
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {matchedTotal} / {totalEntities}
          </span>
        </CardTitle>

        <div className="relative mt-2">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label="筛选索引树实体"
            className="h-7 pr-7 pl-8 text-xs"
            onChange={event => setSearch(event.target.value)}
            placeholder="搜索实体或前缀如 op: / term:…"
            value={search}
          />
          {search.length > 0 ? (
            <button
              aria-label="清空实体筛选"
              className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setSearch('')}
              type="button"
            >
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          ) : null}
        </div>

        <div aria-label="按实体类型筛选" className="mt-2 flex flex-wrap gap-1" role="group">
          <button
            aria-label="显示全部实体类型"
            aria-pressed={effectiveKindFilter === 'all'}
            className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
              effectiveKindFilter === 'all'
                ? 'bg-primary text-primary-foreground'
                : 'bg-muted text-muted-foreground hover:text-foreground'
            }`}
            onClick={() => {
              setKindFilter('all')
              if (parsedQuery.prefixKind !== null) setSearch(parsedQuery.text)
            }}
            type="button"
          >
            全部
          </button>
          {HUB_ENTITY_KIND_ORDER.map(kind => {
            const km = HUB_ENTITY_KIND_META[kind]
            const count = textMatchedByKind.get(kind)?.length ?? 0
            const active = effectiveKindFilter === kind
            return (
              <button
                aria-label={`按类型筛选：${km.label}`}
                aria-pressed={active}
                className={`inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  active
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted text-muted-foreground hover:text-foreground'
                }`}
                key={kind}
                onClick={() => {
                  setKindFilter(prev => (prev === kind ? 'all' : kind))
                  if (parsedQuery.prefixKind !== null) setSearch(parsedQuery.text)
                }}
                type="button"
              >
                <span>{km.shortLabel}</span>
                <span className="font-mono opacity-80">{count}</span>
              </button>
            )
          })}
        </div>

        <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
          <span>8 类实体分层索引</span>
          <div className="flex items-center gap-1">
            <button
              aria-label="展开全部层级"
              className="cursor-pointer hover:text-foreground"
              onClick={() => setExpanded(allBranchIds)}
              type="button"
            >
              展开
            </button>
            <span aria-hidden="true">·</span>
            <button
              aria-label="收起全部层级"
              className="cursor-pointer hover:text-foreground"
              onClick={() => setExpanded([])}
              type="button"
            >
              收起
            </button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="p-2">
        <ScrollArea className="h-[520px]">
          {visibleGroups.length === 0 ? (
            <p className="px-2 py-8 text-center text-xs text-muted-foreground">
              未找到匹配的实体，请调整关键词或类型筛选。
            </p>
          ) : (
            <Tree
              aria-label="按层级组织的统一实体目录树"
              expanded={effectiveExpanded}
              items={treeItems}
              onExpandedChange={setExpanded}
              onValueChange={val => {
                const picked = typeof val === 'string' ? val : null
                if (picked !== null && graph.entityById.has(picked)) {
                  onSelectEntity(picked)
                }
              }}
              value={currentId}
            >
              {visibleGroups.map(group => (
                <TreeItem
                  branch
                  className="flex-col items-stretch gap-0 p-0 hover:bg-transparent data-[selected]:bg-transparent"
                  key={group.id}
                  value={group.id}
                >
                  <TreeItemLabel className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-semibold text-foreground hover:bg-muted">
                    {state => (
                      <>
                        <TreeItemIndicator />
                        {state.expanded ? (
                          <FolderOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                        ) : (
                          <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate">{group.label}</span>
                      </>
                    )}
                  </TreeItemLabel>
                  <TreeGroup className="mt-0.5 ml-3 flex flex-col gap-0.5 border-l border-border/70 pl-1.5">
                    {group.kindBuckets.map(bucket => {
                      const km = HUB_ENTITY_KIND_META[bucket.kind]
                      const hasMore = bucket.all.length > bucket.visible.length
                      const isKindExpanded = expandedKinds[bucket.kind] === true
                      return (
                        <TreeItem
                          branch
                          className="flex-col items-stretch gap-0 p-0 hover:bg-transparent data-[selected]:bg-transparent"
                          key={`kind:${bucket.kind}`}
                          value={`kind:${bucket.kind}`}
                        >
                          <TreeItemLabel className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted">
                            <TreeItemIndicator />
                            <span className={`size-2 shrink-0 rounded-full ${km.dotClass}`} />
                            <span className="min-w-0 flex-1 truncate">{km.label}</span>
                            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                              {bucket.all.length}
                            </span>
                          </TreeItemLabel>
                          <TreeGroup className="mt-0.5 ml-2.5 flex flex-col gap-0.5 border-l border-border/60 pl-1.5">
                            {bucket.visible.map(ent => (
                              <TreeItem
                                className="flex-col items-stretch gap-0 p-0 hover:bg-transparent data-[selected]:bg-transparent"
                                key={ent.id}
                                value={ent.id}
                              >
                                <TreeItemLabel
                                  className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] hover:bg-muted/80 group-data-[selected]/tree-item:bg-accent group-data-[selected]/tree-item:font-semibold group-data-[selected]/tree-item:text-accent-foreground"
                                  onClick={() => onSelectEntity(ent.id)}
                                >
                                  <EntityIcon className="size-3 shrink-0 text-muted-foreground" kind={ent.kind} />
                                  <span className="min-w-0 flex-1 truncate">{ent.title}</span>
                                </TreeItemLabel>
                              </TreeItem>
                            ))}
                            {!isFilteredMode && (hasMore || isKindExpanded) ? (
                              <div className="px-1.5 py-1">
                                <Button
                                  aria-label={
                                    isKindExpanded
                                      ? `收起${km.label}完整列表`
                                      : `展开全部 ${bucket.all.length} 项${km.label}`
                                  }
                                  className="h-6 w-full justify-start px-1.5 text-[10px] text-muted-foreground"
                                  onClick={() =>
                                    setExpandedKinds(prev => ({ ...prev, [bucket.kind]: !isKindExpanded }))
                                  }
                                  size="xs"
                                  type="button"
                                  variant="ghost"
                                >
                                  {isKindExpanded
                                    ? `收起多余${km.shortLabel}`
                                    : `展开其余 ${bucket.all.length - bucket.visible.length} 项…`}
                                </Button>
                              </div>
                            ) : null}
                          </TreeGroup>
                        </TreeItem>
                      )
                    })}
                  </TreeGroup>
                </TreeItem>
              ))}
            </Tree>
          )}
        </ScrollArea>
      </CardContent>
    </Card>
  )
}
