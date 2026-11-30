import { useMemo, useState } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import ArrowDownLeftIcon from 'kubai-icons-react/line/icons/arrow-down-left'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import type { HubRelationKind } from '../../../../scripts/extractors/extract-entities.ts'
import {
  EntityIcon,
  HUB_ENTITY_KIND_META,
  HUB_RELATION_LABELS,
  type HubNeighborEntry,
} from './hub-meta.tsx'

export interface RelationGroupListProps {
  readonly direction: 'out' | 'in'
  readonly items: readonly HubNeighborEntry[]
  readonly onNavigate: (entityId: string) => void
}

export function RelationGroupList({
  direction,
  items,
  onNavigate,
}: RelationGroupListProps): React.JSX.Element {
  const [expandedGroups, setExpandedGroups] = useState<Readonly<Record<string, boolean>>>({})

  const grouped = useMemo(() => {
    const map = new Map<HubRelationKind, HubNeighborEntry[]>()
    for (const item of items) {
      let arr = map.get(item.relation.kind)
      if (arr === undefined) {
        arr = []
        map.set(item.relation.kind, arr)
      }
      arr.push(item)
    }
    return [...map.entries()].sort(
      (a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    )
  }, [items])

  if (grouped.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
        {direction === 'out' ? '该实体没有指向外部的出链关系。' : '暂未发现其他实体引用此实体。'}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {grouped.map(([relKind, entries]) => {
        const heading = direction === 'out'
          ? HUB_RELATION_LABELS[relKind].forward
          : HUB_RELATION_LABELS[relKind].inverse
        const isExpanded = expandedGroups[relKind] === true
        const visible = isExpanded ? entries : entries.slice(0, 6)

        return (
          <section className="rounded-xl border border-border bg-background/50 p-3" key={`${direction}:${relKind}`}>
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                {direction === 'out' ? (
                  <ArrowUpRightIcon aria-hidden="true" className="size-3.5 text-info" />
                ) : (
                  <ArrowDownLeftIcon aria-hidden="true" className="size-3.5 text-success" />
                )}
                <span>{heading}</span>
              </div>
              <Badge variant="secondary">{entries.length} 项</Badge>
            </div>

            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {visible.map((entry, idx) => (
                <button
                  aria-label={`切换到${direction === 'out' ? '出链' : '反链'}实体：${entry.entity.title} (${entry.entity.id})`}
                  className="group flex cursor-pointer flex-col gap-1 rounded-lg border border-border bg-card p-2.5 text-left transition-colors hover:border-info/60 hover:bg-accent/30"
                  key={`${entry.entity.id}:${idx}`}
                  onClick={() => onNavigate(entry.entity.id)}
                  type="button"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <EntityIcon
                        className="size-3.5 shrink-0 text-muted-foreground group-hover:text-info"
                        kind={entry.entity.kind}
                      />
                      <span className="truncate text-xs font-semibold text-foreground group-hover:text-info">
                        {entry.entity.title}
                      </span>
                    </div>
                    <Badge
                      className="h-4 px-1 text-[10px]"
                      variant={HUB_ENTITY_KIND_META[entry.entity.kind].badgeVariant}
                    >
                      {HUB_ENTITY_KIND_META[entry.entity.kind].shortLabel}
                    </Badge>
                  </div>
                  <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                    {entry.entity.summary}
                  </p>
                  <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
                    <span className="truncate">{entry.entity.id}</span>
                    {entry.relation.label !== undefined ? (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-foreground/80">
                        {entry.relation.label}
                      </span>
                    ) : null}
                  </div>
                </button>
              ))}
            </div>

            {entries.length > 6 ? (
              <div className="mt-2.5 text-center">
                <Button
                  aria-label={isExpanded ? `收起${heading}多余条目` : `展开${heading}其余 ${entries.length - 6} 条`}
                  onClick={() => setExpandedGroups(prev => ({ ...prev, [relKind]: !isExpanded }))}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {isExpanded ? '收起多余条目' : `展开其余 ${entries.length - 6} 条关联`}
                </Button>
              </div>
            ) : null}
          </section>
        )
      })}
    </div>
  )
}
