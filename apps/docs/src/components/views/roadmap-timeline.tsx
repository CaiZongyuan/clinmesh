import { useMemo, useState } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from '@clinmesh/ui/components/timeline'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import ClockIcon from 'kubai-icons-react/line/icons/clock'
import HistoryIcon from 'kubai-icons-react/line/icons/history'
import MilestoneIcon from 'kubai-icons-react/line/icons/signpost'
import type { DecisionCategory } from '../../../scripts/extractors/extract-decisions.ts'
import type {
  RoadmapImplementedMilestone,
  RoadmapThemeId,
  RoadmapTimelineProjection,
} from '../../../scripts/extractors/extract-roadmap.ts'

const CURRENT_MAINLINE_ERA_ID = 'era-current-mainline'
import { PORTAL_ROUTES } from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import {
  ADR_CATEGORY_LABELS,
  ADR_CATEGORY_ORDER,
  GovernanceStrip,
} from './roadmap/roadmap-helpers.tsx'
import {
  RoadmapInspector,
  type RoadmapInspectorTab,
  type SelectedRoadmapSubject,
} from './roadmap/roadmap-inspector.tsx'
import {
  ImplementedMilestoneCard,
  MainlineDivider,
  PlannedTrackCard,
} from './roadmap/roadmap-rails.tsx'

export interface RoadmapTimelineViewProps {
  readonly data: RoadmapTimelineProjection
  readonly meta: PortalBuildMeta
}

type HistoryFilterMode = 'milestones' | 'all' | DecisionCategory

function pickDefaultSubject(data: RoadmapTimelineProjection): SelectedRoadmapSubject | null {
  const preferred =
    data.milestones.find(item => item.id === '2026-11-29-interactive-docs-ontology-portal')
    ?? data.milestones[data.milestones.length - 1]
  if (preferred !== undefined) {
    return { kind: 'milestone', item: preferred }
  }
  const firstPlanned = data.plannedTracks[0]
  return firstPlanned !== undefined ? { kind: 'planned', item: firstPlanned } : null
}

export function RoadmapTimelineView({
  data,
  meta,
}: RoadmapTimelineViewProps): React.JSX.Element {
  const [selectedEraId, setSelectedEraId] = useState<string>(CURRENT_MAINLINE_ERA_ID)
  const [themeFilter, setThemeFilter] = useState<RoadmapThemeId | 'all'>('all')
  const [historyFilter, setHistoryFilter] = useState<HistoryFilterMode>(() =>
    data.stats.keyMilestoneCount > 0 ? 'milestones' : 'all',
  )
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc')
  const [inspectorTab, setInspectorTab] = useState<RoadmapInspectorTab>('overview')
  const [selectedSubject, setSelectedSubject] = useState<SelectedRoadmapSubject | null>(() =>
    pickDefaultSubject(data),
  )

  const milestoneById = useMemo(
    () => new Map<string, RoadmapImplementedMilestone>(data.milestones.map(m => [m.id, m])),
    [data.milestones],
  )

  const selectedEra = useMemo(
    () => data.eras.find(era => era.id === selectedEraId) ?? data.eras[0],
    [data.eras, selectedEraId],
  )

  const filteredMilestones = useMemo(() => {
    const list = data.milestones.filter(adr => {
      if (themeFilter !== 'all' && adr.theme !== themeFilter) return false
      if (historyFilter === 'milestones' && !adr.isKeyMilestone) return false
      if (
        historyFilter !== 'milestones'
        && historyFilter !== 'all'
        && adr.category !== historyFilter
      ) {
        return false
      }
      if (selectedEra?.status === 'complete') {
        return adr.eraId === selectedEra.id
      }
      return true
    })
    return sortOrder === 'desc' ? [...list].reverse() : list
  }, [data.milestones, historyFilter, selectedEra, sortOrder, themeFilter])

  const filteredPlannedTracks = useMemo(() => {
    return data.plannedTracks.filter(track => {
      if (themeFilter !== 'all' && track.theme !== themeFilter) return false
      if (selectedEra?.status === 'upcoming' && selectedEra.horizon !== undefined) {
        return track.horizon === selectedEra.horizon
      }
      return true
    })
  }, [data.plannedTracks, selectedEra, themeFilter])

  const nextPlannedTracks = useMemo(
    () => filteredPlannedTracks.filter(track => track.horizon === 'next'),
    [filteredPlannedTracks],
  )
  const laterPlannedTracks = useMemo(
    () => filteredPlannedTracks.filter(track => track.horizon === 'later'),
    [filteredPlannedTracks],
  )

  const handleSelectEra = (eraId: string): void => {
    setSelectedEraId(eraId)
    const era = data.eras.find(candidate => candidate.id === eraId)
    if (era?.status === 'complete') {
      setHistoryFilter('all')
    }
  }

  return (
    <PortalShell
      actions={
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to={PORTAL_ROUTES.decisions}
        >
          <HistoryIcon aria-hidden={true} className="size-3.5" />
          完整 ADR 时间线
        </PortalLink>
      }
      allowExpand
      meta={meta}
      sourceLabel="docs/ROADMAP.md"
      sourcePath="docs/ROADMAP.md"
      viewId="roadmap-timeline"
    >
      <div className="space-y-5">
        <GovernanceStrip
          implementedAdrCount={data.stats.implementedAdrCount}
          latestDate={data.stats.latestImplementedDate}
          meta={meta}
          plannedCount={data.stats.plannedTrackCount}
          productCapabilityCount={data.stats.productCapabilityCount}
        />

        {/* Macro Horizontal Evolution Axis (@clinmesh/ui Timeline) */}
        <Card className="border border-border shadow-none">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <MilestoneIcon aria-hidden={true} className="size-4 text-info" />
                  <span>
                    ClinMesh 全生命周期演进轴（{data.stats.earliestImplementedDate || '起点'} → 未来规划）
                  </span>
                </CardTitle>
                <CardDescription className="mt-0.5 text-xs">
                  点击任意阶段联动筛选下方左右双轨；中间高亮节点为当前主干分界线（Current Mainline）。
                </CardDescription>
              </div>
              <SegmentedControl
                aria-label="按演进主题筛选时间线"
                onValueChange={value => {
                  if (
                    value === 'all'
                    || value === 'clinical-his'
                    || value === 'docs-ontology'
                    || value === 'agent-ops'
                    || value === 'sim-eval-platform'
                  ) {
                    setThemeFilter(value)
                  }
                }}
                value={themeFilter}
              >
                <SegmentedControlItem value="all">全部主题</SegmentedControlItem>
                {data.themes.map(theme => (
                  <SegmentedControlItem key={theme.id} value={theme.id}>
                    {theme.shortLabel}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            <Timeline aria-label="ClinMesh 演进阶段时间轴" loop={false} orientation="horizontal">
              {data.eras.map(era => {
                const isSelected = era.id === selectedEraId
                const markerStatusClass =
                  era.status === 'complete'
                    ? 'border-success bg-success'
                    : era.status === 'current'
                      ? 'scale-115 border-info bg-info'
                      : 'border-dashed border-warning bg-warning/15'
                const markerSelectedClass = isSelected ? 'ring-4 ring-info/25' : ''

                return (
                  <TimelineItem
                    className="min-w-[138px]"
                    data-selected={isSelected ? '' : undefined}
                    key={era.id}
                    onClick={() => {
                      handleSelectEra(era.id)
                    }}
                    status={era.status}
                    value={era.id}
                  >
                    <TimelineMarker className={`${markerStatusClass} ${markerSelectedClass}`} />
                    <TimelineConnector />
                    <TimelineTime className="mt-1">{era.rangeLabel}</TimelineTime>
                    <TimelineTitle
                      className="leading-snug"
                      render={
                        <button
                          aria-label={`筛选演进阶段：${era.rangeLabel} · ${era.label}`}
                          aria-pressed={isSelected}
                          className="cursor-pointer rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={event => {
                            event.stopPropagation()
                            handleSelectEra(era.id)
                          }}
                          type="button"
                        />
                      }
                    >
                      {era.label}
                    </TimelineTitle>
                    <TimelineDescription className="text-[11px]">
                      {era.status === 'complete'
                        ? `${era.adrCount} 篇 ADR`
                        : era.status === 'current'
                          ? '已落地 / 规划分界'
                          : `${era.plannedCount} 项规划`}
                    </TimelineDescription>
                  </TimelineItem>
                )
              })}
            </Timeline>

            {selectedEra !== undefined ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={
                      selectedEra.status === 'complete'
                        ? 'success'
                        : selectedEra.status === 'current'
                          ? 'info'
                          : 'warning'
                    }
                  >
                    {selectedEra.rangeLabel} · {selectedEra.label}
                  </Badge>
                  <span className="text-muted-foreground">{selectedEra.summary}</span>
                </div>
                {selectedEraId !== CURRENT_MAINLINE_ERA_ID ? (
                  <Button
                    onClick={() => {
                      setSelectedEraId(CURRENT_MAINLINE_ERA_ID)
                      setHistoryFilter(data.stats.keyMilestoneCount > 0 ? 'milestones' : 'all')
                    }}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    回到全景基线视角
                  </Button>
                ) : null}
              </div>
            ) : null}
          </CardContent>
        </Card>

        {/* Dual-Horizon Split Timeline with Central Mainline Boundary */}
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.25fr)_176px_minmax(0,1fr)]">
          {/* LEFT: Historical Implemented ADRs */}
          <section
            aria-label="已交付历史里程碑"
            className="flex flex-col overflow-hidden rounded-xl border border-success/35 bg-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-success/25 bg-success/8 px-4 py-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <CheckCircle2Icon aria-hidden={true} className="size-4 text-success" />
                  <h3 className="text-sm font-semibold text-foreground">
                    已交付历史里程碑（Implemented ADRs）
                  </h3>
                  <Badge variant="success">{filteredMilestones.length} 篇</Badge>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  零重复派生自 <code className="font-mono">docs/decisions/implemented/**</code>，每篇均支持直跳决策时间线与实体枢纽
                </p>
              </div>

              <Button
                aria-label={sortOrder === 'desc' ? '当前最新优先，点击切换为时间正序' : '当前时间正序，点击切换为最新优先'}
                onClick={() => {
                  setSortOrder(prev => (prev === 'desc' ? 'asc' : 'desc'))
                }}
                size="xs"
                type="button"
                variant={sortOrder === 'desc' ? 'secondary' : 'outline'}
              >
                {sortOrder === 'desc' ? '最新优先' : '时间正序'}
              </Button>
            </div>

            <div
              aria-label="按里程碑或分类筛选已落地 ADR"
              className="flex flex-wrap items-center gap-1.5 border-b border-border/70 bg-muted/25 px-4 py-2"
              role="group"
            >
              <Button
                aria-pressed={historyFilter === 'milestones'}
                onClick={() => {
                  setHistoryFilter('milestones')
                }}
                size="xs"
                type="button"
                variant={historyFilter === 'milestones' ? 'default' : 'ghost'}
              >
                关键里程碑 ({data.stats.keyMilestoneCount})
              </Button>
              <Button
                aria-pressed={historyFilter === 'all'}
                onClick={() => {
                  setHistoryFilter('all')
                }}
                size="xs"
                type="button"
                variant={historyFilter === 'all' ? 'default' : 'ghost'}
              >
                全部 ({data.stats.implementedAdrCount})
              </Button>
              {ADR_CATEGORY_ORDER.map(cat => (
                <Button
                  aria-pressed={historyFilter === cat}
                  key={cat}
                  onClick={() => {
                    setHistoryFilter(cat)
                  }}
                  size="xs"
                  type="button"
                  variant={historyFilter === cat ? 'default' : 'ghost'}
                >
                  {ADR_CATEGORY_LABELS[cat]}
                </Button>
              ))}
            </div>

            <ScrollArea className="h-[520px]">
              <div className="relative space-y-2.5 p-4">
                <div
                  aria-hidden={true}
                  className="pointer-events-none absolute top-5 bottom-5 left-[29px] w-px bg-success/35"
                />
                {filteredMilestones.length === 0 ? (
                  <div className="py-12 text-center text-xs text-muted-foreground">
                    当前阶段/主题下暂无匹配 ADR，可切换上方阶段或点击“全部”。
                  </div>
                ) : (
                  filteredMilestones.map(adr => (
                    <ImplementedMilestoneCard
                      isActive={
                        selectedSubject?.kind === 'milestone' && selectedSubject.item.id === adr.id
                      }
                      key={adr.id}
                      milestone={adr}
                      onSelect={item => {
                        setSelectedSubject({ kind: 'milestone', item })
                      }}
                    />
                  ))
                )}
              </div>
            </ScrollArea>
          </section>

          {/* CENTER: CURRENT MAINLINE DIVIDER */}
          <MainlineDivider stats={data.stats} />

          {/* RIGHT: Planned Future Tracks (ROADMAP.md only) */}
          <section
            aria-label="规划演进轨道"
            className="flex flex-col overflow-hidden rounded-xl border border-dashed border-warning/55 bg-card"
          >
            <div className="border-b border-dashed border-warning/40 bg-warning/10 px-4 py-3">
              <div className="flex items-center gap-2">
                <ClockIcon aria-hidden={true} className="size-4 text-warning" />
                <h3 className="text-sm font-semibold text-foreground">
                  规划演进轨道（Planned · ROADMAP.md）
                </h3>
                <Badge variant="warning">{filteredPlannedTracks.length} 项</Badge>
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                仅登记于 <code className="font-mono">docs/ROADMAP.md</code>（状态为{' '}
                <code className="font-mono">planned</code>），绝不混同已实现能力
              </p>
            </div>

            <ScrollArea className="h-[520px]">
              <div className="space-y-4 p-4">
                {filteredPlannedTracks.length === 0 ? (
                  <div className="py-12 text-center text-xs text-muted-foreground">
                    当前阶段/主题下暂无匹配规划方向，可切换上方演进阶段或主题。
                  </div>
                ) : (
                  <>
                    {nextPlannedTracks.length > 0 ? (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-foreground">
                            近期规划轨道（Next · 已有追踪脉络）
                          </span>
                          <Badge className="text-[10px]" variant="warning">
                            {nextPlannedTracks.length} 项
                          </Badge>
                        </div>
                        {nextPlannedTracks.map(track => (
                          <PlannedTrackCard
                            isActive={
                              selectedSubject?.kind === 'planned' && selectedSubject.item.id === track.id
                            }
                            key={track.id}
                            onSelect={item => {
                              setSelectedSubject({ kind: 'planned', item })
                            }}
                            track={track}
                          />
                        ))}
                      </div>
                    ) : null}

                    {laterPlannedTracks.length > 0 ? (
                      <div
                        className={`space-y-2 ${
                          nextPlannedTracks.length > 0 ? 'border-t border-border/70 pt-3' : ''
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-foreground">
                            远期探索轨道（Later · 待立项）
                          </span>
                          <Badge className="text-[10px]" variant="outline">
                            {laterPlannedTracks.length} 项
                          </Badge>
                        </div>
                        {laterPlannedTracks.map(track => (
                          <PlannedTrackCard
                            isActive={
                              selectedSubject?.kind === 'planned' && selectedSubject.item.id === track.id
                            }
                            key={track.id}
                            onSelect={item => {
                              setSelectedSubject({ kind: 'planned', item })
                            }}
                            track={track}
                          />
                        ))}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </ScrollArea>
          </section>
        </div>

        {/* Bottom Selected Item Inspector */}
        {selectedSubject !== null ? (
          <RoadmapInspector
            activeTab={inspectorTab}
            meta={meta}
            milestoneById={milestoneById}
            onTabChange={setInspectorTab}
            productBaseline={data.productBaseline}
            roadmapBoundaries={data.roadmapBoundaries}
            subject={selectedSubject}
          />
        ) : null}
      </div>
    </PortalShell>
  )
}
