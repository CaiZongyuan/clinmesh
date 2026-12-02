import { Badge } from '@clinmesh/ui/components/badge'
import ArrowLeftIcon from 'kubai-icons-react/line/icons/arrow-left'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import CalendarIcon from 'kubai-icons-react/line/icons/calendar'
import FlagIcon from 'kubai-icons-react/line/icons/flag'
import HistoryIcon from 'kubai-icons-react/line/icons/history'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import type {
  RoadmapBaselineStats,
  RoadmapImplementedMilestone,
  RoadmapPlannedTrack,
} from '../../../../scripts/extractors/extract-roadmap.ts'
import { toDecisionUrl, toEntityHubUrl } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import {
  ADR_CATEGORY_LABELS,
  IssueLinkPill,
  StatusBadge,
  THEME_LABELS,
} from './roadmap-helpers.tsx'

export function ImplementedMilestoneCard({
  milestone,
  isActive,
  onSelect,
}: {
  readonly milestone: RoadmapImplementedMilestone
  readonly isActive: boolean
  readonly onSelect: (item: RoadmapImplementedMilestone) => void
}): React.JSX.Element {
  return (
    <div
      className={`relative rounded-lg border p-3 pl-9 transition-all ${
        isActive
          ? 'border-info bg-accent/60 shadow-2xs'
          : 'border-border/80 bg-background/60 hover:border-success/60 hover:bg-muted/40'
      }`}
    >
      <span
        aria-hidden={true}
        className={`absolute top-4 left-3.5 size-2.5 rounded-full border-2 ${
          milestone.isKeyMilestone
            ? 'border-success bg-success'
            : 'border-success/70 bg-card'
        }`}
      />

      <button
        aria-label={`查看已落地决策：${milestone.title}`}
        aria-pressed={isActive}
        className="group block w-full text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => {
          onSelect(milestone)
        }}
        type="button"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-success tabular-nums">
            <CalendarIcon aria-hidden={true} className="size-3" />
            {milestone.date}
          </span>
          <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
            {ADR_CATEGORY_LABELS[milestone.category]}
          </Badge>
          <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
            {THEME_LABELS[milestone.theme]}
          </Badge>
          {milestone.isKeyMilestone ? (
            <Badge className="h-4 px-1.5 text-[10px]" variant="success">
              关键里程碑
            </Badge>
          ) : null}
        </div>
        <div className="mt-1 text-xs leading-snug font-semibold text-foreground group-hover:text-info">
          {milestone.title}
        </div>
        <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
          {milestone.excerpt}
        </p>
      </button>

      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border/50 pt-1.5 text-[11px]">
        <PortalLink
          className="inline-flex items-center gap-1 font-medium text-info hover:underline"
          to={toDecisionUrl(milestone.id)}
        >
          <HistoryIcon aria-hidden={true} className="size-3" />
          <span>决策时间线</span>
        </PortalLink>
        <PortalLink
          className="inline-flex items-center gap-1 text-muted-foreground hover:text-info hover:underline"
          to={toEntityHubUrl(`adr:${milestone.id}`)}
        >
          <NetworkIcon aria-hidden={true} className="size-3" />
          <span>实体枢纽</span>
        </PortalLink>
      </div>
    </div>
  )
}

export function PlannedTrackCard({
  track,
  isActive,
  onSelect,
}: {
  readonly track: RoadmapPlannedTrack
  readonly isActive: boolean
  readonly onSelect: (item: RoadmapPlannedTrack) => void
}): React.JSX.Element {
  const isNext = track.horizon === 'next'
  return (
    <div
      className={`rounded-lg border border-dashed p-3 transition-all ${
        isActive
          ? 'border-info bg-accent/60 shadow-2xs'
          : isNext
            ? 'border-warning/50 bg-warning/5 hover:border-warning hover:bg-warning/10'
            : 'border-border bg-muted/35 hover:border-muted-foreground/60 hover:bg-muted/55'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge compact status="planned" />
          <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
            {THEME_LABELS[track.theme]}
          </Badge>
          {track.isUnassigned ? (
            <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
              待立项
            </Badge>
          ) : null}
        </div>
        {track.issues.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {track.issues.map(num => (
              <IssueLinkPill issueNumber={num} key={num} />
            ))}
          </div>
        ) : null}
      </div>

      <button
        aria-label={`查看规划方向：${track.title}`}
        aria-pressed={isActive}
        className="mt-1.5 block w-full text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => {
          onSelect(track)
        }}
        type="button"
      >
        <div className="text-xs font-semibold text-foreground">{track.title}</div>
        <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
          {track.summary}
        </p>
        <div className="mt-1.5 text-[10px] text-muted-foreground">
          <span className="font-medium text-foreground">追踪状态：</span>
          <span>{track.trackingLabel}</span>
        </div>
      </button>
    </div>
  )
}

export function MainlineDivider({
  stats,
}: {
  readonly stats: RoadmapBaselineStats
}): React.JSX.Element {
  return (
    <aside
      aria-label="Current Mainline · 当前主干分界线"
      className="flex flex-col items-center justify-between gap-4 rounded-xl border-2 border-info/55 bg-info/8 px-3 py-4 text-center"
    >
      <div className="space-y-1.5">
        <div className="mx-auto flex size-9 items-center justify-center rounded-full bg-info text-info-foreground shadow-xs">
          <FlagIcon aria-hidden={true} className="size-4" />
        </div>
        <div className="font-mono text-[11px] font-bold tracking-wider text-info uppercase">
          Current Mainline
        </div>
        <div className="text-xs font-semibold text-foreground">当前主干分界线</div>
        {stats.latestImplementedDate !== '' ? (
          <div className="font-mono text-[11px] text-muted-foreground">
            截至 {stats.latestImplementedDate}
          </div>
        ) : null}
      </div>

      <div className="flex w-full flex-col gap-2 text-left">
        <div className="rounded-lg border border-border bg-card p-2">
          <div className="font-mono text-base font-bold text-success tabular-nums">
            {stats.implementedAdrCount}
          </div>
          <div className="text-[10px] text-muted-foreground">已合入决策 Note</div>
        </div>
        <div className="rounded-lg border border-border bg-card p-2">
          <div className="font-mono text-base font-bold text-foreground tabular-nums">
            {stats.productCapabilityCount}
          </div>
          <div className="text-[10px] text-muted-foreground">已交付临床业务线</div>
        </div>
        <div className="rounded-lg border border-border bg-card p-2">
          <div className="font-mono text-base font-bold text-info tabular-nums">
            {stats.entrySurfaceCount}
          </div>
          <div className="text-[10px] text-muted-foreground">统一内核协作入口</div>
        </div>
        <div className="rounded-lg border border-dashed border-warning/60 bg-warning/10 p-2">
          <div className="font-mono text-base font-bold text-warning tabular-nums">
            {stats.plannedTrackCount}
          </div>
          <div className="text-[10px] text-muted-foreground">ROADMAP 规划方向</div>
        </div>
      </div>

      <div className="w-full space-y-1 border-t border-info/30 pt-3 text-[10px] leading-snug text-muted-foreground">
        <div className="flex items-center justify-center gap-1 font-medium text-success">
          <ArrowLeftIcon aria-hidden={true} className="size-3" />
          <span>左侧：已实现事实</span>
        </div>
        <div className="flex items-center justify-center gap-1 font-medium text-warning">
          <span>右侧：ROADMAP 规划</span>
          <ArrowRightIcon aria-hidden={true} className="size-3" />
        </div>
      </div>
    </aside>
  )
}
