import * as React from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent } from '@clinmesh/ui/components/card'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@clinmesh/ui/components/empty'
import { Input } from '@clinmesh/ui/components/input'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Timeline } from '@clinmesh/ui/components/timeline'
import ArrowDownUpIcon from 'kubai-icons-react/line/icons/arrow-up-down'
import HistoryIcon from 'kubai-icons-react/line/icons/history'
import MapIcon from 'kubai-icons-react/line/icons/map'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import XIcon from 'kubai-icons-react/line/icons/x'
import type {
  DecisionCategory,
  DecisionModuleSummary,
  DecisionRecord,
} from '../../../scripts/extractors/extract-decisions.ts'
import { expandDecisions, type CompactDecisionsProjection } from '../../lib/decisions-projection.ts'
import {
  PORTAL_ROUTES,
  readClientQueryParam,
  writeClientQueryParam,
} from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import { DecisionTimelineCard } from './decisions/decision-card.tsx'
import {
  CATEGORY_META,
  CATEGORY_ORDER,
  matchesDecisionQuery,
  resolveMonthTheme,
} from './decisions/decision-helpers.tsx'

export interface DecisionsTimelineProps {
  readonly data: CompactDecisionsProjection
  readonly meta: PortalBuildMeta
}

type ScopeFilter = 'all' | 'curated'
type SortOrder = 'desc' | 'asc'

function pickInitialFocusDecision(
  decisions: readonly DecisionRecord[],
  incomingRefsById: ReadonlyMap<string, readonly string[]>,
): DecisionRecord | undefined {
  const hasReferences = (adr: DecisionRecord): boolean => adr.refs.length > 0 || incomingRefsById.has(adr.id)
  return (
    decisions
      .slice(0, 8)
      .find(a => a.portalRoute !== undefined && a.paths.length > 0 && hasReferences(a))
    ?? decisions
      .slice(0, 8)
      .find(a => a.paths.length > 0 && hasReferences(a))
    ?? decisions[0]
  )
}

export function DecisionsTimeline({
  data: compact,
  meta,
}: DecisionsTimelineProps): React.JSX.Element {
  const data = React.useMemo(() => expandDecisions(compact), [compact])
  const incomingRefsById = React.useMemo(() => {
    const refsById = new Map<string, string[]>()
    for (const adr of data.decisions) {
      for (const ref of adr.refs) {
        const sources = refsById.get(ref.to)
        if (sources === undefined) refsById.set(ref.to, [adr.id])
        else sources.push(adr.id)
      }
    }
    for (const sources of refsById.values()) {
      sources.sort((a, b) => a < b ? 1 : a > b ? -1 : 0)
    }
    return refsById
  }, [data.decisions])

  const [query, setQuery] = React.useState('')
  const [scopeFilter, setScopeFilter] = React.useState<ScopeFilter>('all')
  const [categoryFilter, setCategoryFilter] = React.useState<DecisionCategory | 'all'>('all')
  const [monthFilter, setMonthFilter] = React.useState<string | 'all'>('all')
  const [moduleFilter, setModuleFilter] = React.useState<string | null>(null)
  const [sortOrder, setSortOrder] = React.useState<SortOrder>('desc')
  const [expandedIds, setExpandedIds] = React.useState<ReadonlySet<string>>(() => {
    const initial = pickInitialFocusDecision(data.decisions, incomingRefsById)
    return initial !== undefined ? new Set([initial.id]) : new Set()
  })
  const [detailedIds, setDetailedIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const [focusedId, setFocusedId] = React.useState<string | null>(
    () => pickInitialFocusDecision(data.decisions, incomingRefsById)?.id ?? null,
  )

  const adrMap = React.useMemo(
    () => new Map<string, DecisionRecord>(data.decisions.map(a => [a.id, a])),
    [data.decisions],
  )
  const moduleMap = React.useMemo(
    () => new Map<string, DecisionModuleSummary>(data.modules.map(m => [m.id, m])),
    [data.modules],
  )

  // Client-only deep-link initialization (`?adr=<id>` and optional `?module=<id>`), strictly SSR-safe
  React.useEffect(() => {
    const rawAdr = readClientQueryParam('adr')
    if (rawAdr !== null && rawAdr.trim() !== '') {
      const normalized = rawAdr.trim().replace(/^adr:/, '')
      if (adrMap.has(normalized)) {
        setQuery('')
        setScopeFilter('all')
        setCategoryFilter('all')
        setMonthFilter('all')
        setModuleFilter(null)
        setFocusedId(normalized)
        setExpandedIds(new Set([normalized]))
        if (typeof document !== 'undefined' && typeof window !== 'undefined') {
          window.requestAnimationFrame(() => {
            const el = document.getElementById(`tl-adr-${normalized}`)
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          })
        }
        return
      }
    }

    const rawModule = readClientQueryParam('module')
    if (rawModule !== null && rawModule.trim() !== '' && moduleMap.has(rawModule.trim())) {
      setModuleFilter(rawModule.trim())
    }
  }, [adrMap, moduleMap])

  const filtered = React.useMemo(() => {
    const list = data.decisions.filter(adr => {
      if (scopeFilter === 'curated' && adr.portalRoute === undefined) return false
      if (categoryFilter !== 'all' && adr.category !== categoryFilter) return false
      if (monthFilter !== 'all' && adr.month !== monthFilter) return false
      if (
        moduleFilter !== null
        && !adr.modules.includes(moduleFilter)
        && !adr.contracts.includes(moduleFilter)
      ) {
        return false
      }
      return matchesDecisionQuery(adr, query)
    })

    return sortOrder === 'desc'
      ? list
      : [...list].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }, [categoryFilter, data.decisions, moduleFilter, monthFilter, query, scopeFilter, sortOrder])

  const groupedByMonth = React.useMemo(() => {
    const map = new Map<string, DecisionRecord[]>()
    for (const adr of filtered) {
      const bucket = map.get(adr.month)
      if (bucket !== undefined) bucket.push(adr)
      else map.set(adr.month, [adr])
    }
    return [...map.entries()].map(([month, items]) => {
      const [y, m] = month.split('-')
      return {
        month,
        label: `${y} 年 ${Number.parseInt(m ?? '1', 10)} 月`,
        theme: resolveMonthTheme(month),
        items,
      }
    })
  }, [filtered])

  const toggleExpand = React.useCallback((id: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
        writeClientQueryParam('adr', null)
      } else {
        next.add(id)
        setFocusedId(id)
        writeClientQueryParam('adr', id)
      }
      return next
    })
  }, [])

  const toggleDetailed = React.useCallback((id: string) => {
    setDetailedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const toggleModuleFilter = React.useCallback((modId: string) => {
    setModuleFilter(prev => (prev === modId ? null : modId))
  }, [])

  const jumpToAdr = React.useCallback(
    (targetId: string) => {
      if (!adrMap.has(targetId)) return
      setQuery('')
      setScopeFilter('all')
      setCategoryFilter('all')
      setMonthFilter('all')
      setModuleFilter(null)
      setFocusedId(targetId)
      setExpandedIds(prev => new Set([...prev, targetId]))
      writeClientQueryParam('adr', targetId)
      if (typeof document !== 'undefined' && typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          const el = document.getElementById(`tl-adr-${targetId}`)
          el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        })
      }
    },
    [adrMap],
  )

  const clearAllFilters = React.useCallback((): void => {
    setQuery('')
    setScopeFilter('all')
    setCategoryFilter('all')
    setMonthFilter('all')
    setModuleFilter(null)
  }, [])

  const hasFilters =
    query.trim() !== ''
    || scopeFilter !== 'all'
    || categoryFilter !== 'all'
    || monthFilter !== 'all'
    || moduleFilter !== null

  return (
    <PortalShell
      actions={
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to={PORTAL_ROUTES.roadmap}
        >
          <MapIcon aria-hidden={true} className="size-3.5" />
          演进路线图
        </PortalLink>
      }
      meta={meta}
      sourceLabel="docs/decisions/README.md"
      sourcePath="docs/decisions/README.md"
      viewId="decisions-timeline"
    >
      <div className="space-y-5">
        {/* Monthly milestone overview strip with stacked category micro-bars */}
        <section aria-label="演进阶段总览" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {data.months.map(m => {
            const active = monthFilter === m.id
            return (
              <button
                aria-label={`按月份筛选：${m.label}（${m.count} 篇）`}
                aria-pressed={active}
                className={`group flex flex-col justify-between gap-2.5 rounded-xl border p-3.5 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  active
                    ? 'border-info bg-info/8 shadow-xs ring-1 ring-info/30'
                    : 'border-border bg-card hover:border-info/50 hover:bg-muted/30'
                }`}
                key={m.id}
                onClick={() => { setMonthFilter(prev => (prev === m.id ? 'all' : m.id)) }}
                type="button"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">{m.label}</span>
                  <Badge variant={active ? 'info' : 'secondary'}>{m.count} 篇</Badge>
                </div>
                <p className="text-xs leading-snug text-muted-foreground">
                  {resolveMonthTheme(m.id)}
                </p>
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  {CATEGORY_ORDER.map(cat => {
                    const n = m.byCategory[cat]
                    if (n === 0) return null
                    const pct = (n / Math.max(m.count, 1)) * 100
                    return (
                      <span
                        className={CATEGORY_META[cat].dotClass}
                        key={cat}
                        style={{ width: `${pct}%` }}
                        title={`${CATEGORY_META[cat].label}：${n} 篇`}
                      />
                    )
                  })}
                </div>
              </button>
            )
          })}
        </section>

        {/* Toolbar: search, scope segmented control, sort, bulk expand/collapse, category pills */}
        <Card size="sm">
          <CardContent className="space-y-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative min-w-[240px] flex-1">
                <SearchIcon
                  aria-hidden={true}
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  aria-label="搜索架构决策"
                  className="pl-8"
                  onChange={e => { setQuery(e.target.value) }}
                  placeholder="搜索标题、问题背景、模块名（如 apps/web）、文件路径或 #Issue 号…"
                  type="search"
                  value={query}
                />
              </div>

              <SegmentedControl
                aria-label="按收录范围筛选"
                onValueChange={next => {
                  if (next === 'all' || next === 'curated') {
                    setScopeFilter(next)
                  }
                }}
                value={scopeFilter}
              >
                <SegmentedControlItem value="all">
                  全部已落地 ({data.stats.total})
                </SegmentedControlItem>
                <SegmentedControlItem value="curated">
                  精选全文页 ({data.stats.curatedCount})
                </SegmentedControlItem>
              </SegmentedControl>

              <Button
                aria-label={sortOrder === 'desc' ? '当前最新优先，点击切换为时间正序' : '当前时间正序，点击切换为最新优先'}
                onClick={() => { setSortOrder(prev => (prev === 'desc' ? 'asc' : 'desc')) }}
                size="sm"
                type="button"
                variant="outline"
              >
                <ArrowDownUpIcon aria-hidden={true} className="size-3.5" />
                <span>{sortOrder === 'desc' ? '最新优先' : '时间正序'}</span>
              </Button>

              <Button
                onClick={() => {
                  if (expandedIds.size > 0) {
                    setExpandedIds(new Set())
                    writeClientQueryParam('adr', null)
                  } else {
                    setExpandedIds(new Set(filtered.slice(0, 12).map(a => a.id)))
                  }
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                {expandedIds.size > 0 ? '全部收起' : '展开前 12 篇'}
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                aria-pressed={categoryFilter === 'all'}
                className={`rounded-md border px-2 py-0.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  categoryFilter === 'all'
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
                onClick={() => { setCategoryFilter('all') }}
                type="button"
              >
                全部分类
              </button>

              {CATEGORY_ORDER.map(cat => {
                const metaCat = CATEGORY_META[cat]
                const active = categoryFilter === cat
                const count = data.stats.byCategory[cat]
                return (
                  <button
                    aria-pressed={active}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? metaCat.badgeClass
                        : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
                    }`}
                    key={cat}
                    onClick={() => { setCategoryFilter(prev => (prev === cat ? 'all' : cat)) }}
                    type="button"
                  >
                    <span aria-hidden="true" className={`size-2 rounded-full ${metaCat.dotClass}`} />
                    <span>{metaCat.label}</span>
                    <span className="font-mono text-[11px] opacity-75">{count}</span>
                  </button>
                )
              })}

              {moduleFilter !== null ? (
                <span className="ml-1 inline-flex items-center gap-1 rounded-md border border-info/40 bg-info/12 px-2 py-0.5 font-mono text-xs text-info">
                  <span>模块：{moduleMap.get(moduleFilter)?.shortLabel ?? moduleFilter}</span>
                  <button
                    aria-label="移除模块筛选"
                    className="rounded hover:bg-info/20"
                    onClick={() => { setModuleFilter(null) }}
                    type="button"
                  >
                    <XIcon aria-hidden="true" className="size-3" />
                  </button>
                </span>
              ) : null}

              <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                <span aria-live="polite">
                  显示 <strong className="font-mono text-foreground">{filtered.length}</strong> / {data.stats.total} 篇已落地决策
                </span>
                {hasFilters ? (
                  <Button onClick={clearAllFilters} size="xs" type="button" variant="ghost">
                    清空筛选
                  </Button>
                ) : null}
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Main vertical grouped timeline */}
        {groupedByMonth.length === 0 ? (
          <Empty className="border border-border bg-card py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <HistoryIcon aria-hidden={true} />
              </EmptyMedia>
              <EmptyTitle>没有匹配的架构决策记录</EmptyTitle>
              <EmptyDescription>
                尝试放宽搜索关键词、切换收录范围或清除当前模块与分类筛选。
              </EmptyDescription>
            </EmptyHeader>
            <Button onClick={clearAllFilters} size="sm" type="button" variant="outline">
              重置全部筛选
            </Button>
          </Empty>
        ) : (
          <div className="space-y-8">
            {groupedByMonth.map(group => (
              <section aria-label={group.label} className="space-y-3" key={group.month}>
                <div className="flex flex-wrap items-center gap-2.5 border-b border-border pb-2">
                  <h2 className="text-base font-semibold text-foreground">{group.label}</h2>
                  <Badge variant="outline">{group.items.length} 篇决策</Badge>
                  <span className="text-xs text-muted-foreground">{group.theme}</span>
                </div>

                <Timeline
                  aria-label={`${group.label} 决策演进时间线`}
                  className="gap-2.5"
                  orientation="vertical"
                >
                  {group.items.map(adr => (
                    <DecisionTimelineCard
                      adr={adr}
                      adrMap={adrMap}
                      incomingRefs={incomingRefsById.get(adr.id) ?? []}
                      isDetailed={detailedIds.has(adr.id)}
                      isExpanded={expandedIds.has(adr.id)}
                      isFocused={focusedId === adr.id}
                      key={adr.id}
                      meta={meta}
                      moduleFilter={moduleFilter}
                      moduleMap={moduleMap}
                      onJumpToAdr={jumpToAdr}
                      onToggleDetailed={toggleDetailed}
                      onToggleExpand={toggleExpand}
                      onToggleModule={toggleModuleFilter}
                      query={query}
                    />
                  ))}
                </Timeline>
              </section>
            ))}
          </div>
        )}
      </div>
    </PortalShell>
  )
}
