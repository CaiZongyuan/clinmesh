import type * as React from 'react'
import { Button } from '@clinmesh/ui/components/button'
import { HighlightText } from '@clinmesh/ui/components/highlight-text'
import {
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from '@clinmesh/ui/components/timeline'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import ChevronDownIcon from 'kubai-icons-react/line/icons/chevron-down'
import ChevronUpIcon from 'kubai-icons-react/line/icons/chevron-up'
import CompassIcon from 'kubai-icons-react/line/icons/compass'
import GitBranchIcon from 'kubai-icons-react/line/icons/git-branch'
import GitPullRequestIcon from 'kubai-icons-react/line/icons/git-pull-request'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import ScaleIcon from 'kubai-icons-react/line/icons/scale'
import type {
  DecisionModuleSummary,
  DecisionRecord,
  DecisionSection,
} from '../../../../scripts/extractors/extract-decisions.ts'
import { toEntityHubUrl } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import {
  CATEGORY_META,
  CategoryBadge,
  findDecisionSearchSnippet,
  ModuleChip,
} from './decision-helpers.tsx'

export interface DecisionTimelineCardProps {
  readonly adr: DecisionRecord
  readonly incomingRefs: readonly string[]
  readonly meta: PortalBuildMeta
  readonly query: string
  readonly isExpanded: boolean
  readonly isDetailed: boolean
  readonly isFocused: boolean
  readonly moduleFilter: string | null
  readonly adrMap: ReadonlyMap<string, DecisionRecord>
  readonly moduleMap: ReadonlyMap<string, DecisionModuleSummary>
  readonly onToggleExpand: (id: string) => void
  readonly onToggleDetailed: (id: string) => void
  readonly onToggleModule: (moduleId: string) => void
  readonly onJumpToAdr: (targetId: string) => void
}

interface QuadrantSlot {
  readonly key: string
  readonly section: DecisionSection | undefined
  readonly step: string
  readonly icon: React.ComponentType<{ readonly className?: string; readonly 'aria-hidden'?: boolean }>
  readonly accent: string
}

function shouldShowSummaryAbovePoints(section: DecisionSection): boolean {
  const firstPoint = section.points[0]
  if (firstPoint === undefined) return true
  const prefix = section.summary.replace(/…$/, '').slice(0, 28)
  return prefix.length > 0 && !firstPoint.startsWith(prefix)
}

export function DecisionTimelineCard({
  adr,
  incomingRefs,
  meta,
  query,
  isExpanded,
  isDetailed,
  isFocused,
  moduleFilter,
  adrMap,
  moduleMap,
  onToggleExpand,
  onToggleDetailed,
  onToggleModule,
  onJumpToAdr,
}: DecisionTimelineCardProps): React.JSX.Element {
  const catMeta = CATEGORY_META[adr.category]
  const snippet = findDecisionSearchSnippet(adr, query)
  const panelId = `tl-adr-panel-${adr.id}`

  const slots: readonly QuadrantSlot[] = [
    {
      key: 'problem',
      section: adr.sections.problem,
      step: '01 问题与动机',
      icon: AlertTriangleIcon,
      accent: 'border-t-warning/80',
    },
    {
      key: 'decision',
      section: adr.sections.decision,
      step: '02 核心决议',
      icon: CompassIcon,
      accent: 'border-t-info/80',
    },
    {
      key: 'alternatives',
      section: adr.sections.alternatives,
      step: '03 放弃的备选方案',
      icon: ScaleIcon,
      accent: 'border-t-destructive/70',
    },
    {
      key: 'consequences',
      section: adr.sections.consequences,
      step: '04 后果与代价',
      icon: CheckCircle2Icon,
      accent: 'border-t-success/80',
    },
  ]

  const hasStructuredPoints = slots.some(slot => (slot.section?.points.length ?? 0) > 0)

  return (
    <TimelineItem
      className="flex-row items-stretch gap-0 rounded-none p-0 text-left hover:bg-transparent data-[selected]:bg-transparent"
      id={`tl-adr-${adr.id}`}
      status="complete"
      value={adr.id}
    >
      {/* Left date + vertical marker rail */}
      <div className="relative flex w-[92px] shrink-0 items-stretch justify-end gap-2.5 pr-4">
        <TimelineTime
          className="pt-3.5 text-right font-mono text-[11px] font-medium text-muted-foreground"
          dateTime={adr.date}
        >
          {adr.date.slice(5)}
        </TimelineTime>
        <div className="relative flex w-4 flex-col items-center pt-4">
          <TimelineMarker
            className={`size-3 shrink-0 border-2 border-card ring-2 ring-border group-data-[status=complete]/tl-item:border-card ${catMeta.dotClass}`}
          />
          <TimelineConnector className="top-7 left-1/2 h-[calc(100%-6px)] w-px -translate-x-1/2 bg-border group-data-[status=complete]/tl-item:bg-border" />
        </div>
      </div>

      {/* Right decision card */}
      <div
        className={`min-w-0 flex-1 rounded-xl border border-l-3 bg-card transition-all ${catMeta.borderAccentClass} ${
          isFocused || isExpanded
            ? 'border-info/60 shadow-xs'
            : 'border-border hover:border-info/40'
        }`}
      >
        <button
          aria-controls={panelId}
          aria-expanded={isExpanded}
          className="flex w-full items-start justify-between gap-3 p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={() => { onToggleExpand(adr.id) }}
          type="button"
        >
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <CategoryBadge category={adr.category} compact />
              {adr.portalRoute !== undefined ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-info/35 bg-info/10 px-1.5 py-0.5 text-[11px] font-medium text-info">
                  <BookOpenIcon aria-hidden={true} className="size-3 shrink-0" />
                  <span>精选全文</span>
                </span>
              ) : null}
              {adr.githubRefs.slice(0, 3).map(g => (
                <span
                  className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                  key={`${g.kind}:${g.number}`}
                >
                  <GitPullRequestIcon aria-hidden={true} className="size-2.5" />
                  {g.kind === 'pr' ? `PR #${g.number}` : `#${g.number}`}
                </span>
              ))}
              {adr.refs.length + incomingRefs.length > 0 ? (
                <span className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  <GitBranchIcon aria-hidden={true} className="size-2.5" />
                  引用 {adr.refs.length} · 被引 {incomingRefs.length}
                </span>
              ) : null}
            </div>

            <TimelineTitle className="text-sm font-semibold leading-snug text-foreground">
              <HighlightText query={query} text={adr.title} />
            </TimelineTitle>

            {!isExpanded ? (
              <TimelineDescription className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                {snippet !== null ? (
                  <HighlightText query={query} text={snippet} />
                ) : (
                  adr.sections.problem?.summary ?? ''
                )}
              </TimelineDescription>
            ) : null}

            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {adr.modules.slice(0, 5).map(modId => (
                <span
                  className="rounded border border-border/80 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                  key={modId}
                >
                  {moduleMap.get(modId)?.shortLabel ?? modId}
                </span>
              ))}
              {adr.modules.length > 5 ? (
                <span className="font-mono text-[10px] text-muted-foreground">
                  +{adr.modules.length - 5}
                </span>
              ) : null}
            </div>
          </div>

          <span className="mt-1 inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-[11px] font-medium text-muted-foreground">
            {isExpanded ? (
              <>
                <span>收起</span>
                <ChevronUpIcon aria-hidden={true} className="size-3.5" />
              </>
            ) : (
              <>
                <span>展开取舍</span>
                <ChevronDownIcon aria-hidden={true} className="size-3.5" />
              </>
            )}
          </span>
        </button>

        {/* In-place progressive disclosure: Problem -> Decision -> Alternatives -> Consequences */}
        {isExpanded ? (
          <div
            aria-label={`决策详情：${adr.title}`}
            className="space-y-4 border-t border-border bg-muted/15 p-4"
            id={panelId}
            role="region"
          >
            {/* Top actions & provenance bar */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {adr.portalRoute !== undefined ? (
                  <PortalLink
                    className="inline-flex items-center gap-1 rounded border border-info/40 bg-info/12 px-2 py-0.5 text-xs font-medium text-info transition-colors hover:bg-info/20"
                    title={adr.portalTitle ?? adr.title}
                    to={adr.portalRoute}
                  >
                    <BookOpenIcon aria-hidden={true} className="size-3.5 shrink-0" />
                    <span>阅读精选全文页</span>
                  </PortalLink>
                ) : null}

                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                  to={toEntityHubUrl(`adr:${adr.id}`)}
                >
                  <NetworkIcon aria-hidden={true} className="size-3.5 shrink-0 text-info" />
                  <span>实体枢纽反链</span>
                </PortalLink>

                <SourceLink label={adr.path} meta={meta} path={adr.path} />

                {adr.githubRefs.map(g => (
                  <a
                    className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-mono text-xs text-foreground transition-colors hover:border-info hover:text-info"
                    href={g.url}
                    key={`${g.kind}:${g.number}`}
                    rel="noreferrer"
                    target="_blank"
                  >
                    <GitPullRequestIcon aria-hidden={true} className="size-3" />
                    {g.kind === 'pr' ? `PR #${g.number}` : `Issue #${g.number}`}
                  </a>
                ))}
              </div>

              {hasStructuredPoints ? (
                <Button
                  aria-pressed={isDetailed}
                  onClick={() => { onToggleDetailed(adr.id) }}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {isDetailed ? '切换为精简摘要' : `展开结构化要点（原文 ${adr.chars} 字）`}
                </Button>
              ) : (
                <span className="font-mono text-[11px] text-muted-foreground">
                  原文 {adr.chars} 字
                </span>
              )}
            </div>

            {/* 4-step structured decision chain */}
            <div className="grid gap-3 md:grid-cols-2">
              {slots.map(slot =>
                slot.section === undefined ? null : (
                  <div
                    className={`rounded-lg border border-border border-t-2 bg-card p-3 ${slot.accent}`}
                    key={slot.key}
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-xs font-semibold text-foreground">
                      <span className="inline-flex items-center gap-1.5">
                        <slot.icon aria-hidden={true} className="size-3.5 text-muted-foreground" />
                        <span>{slot.step}</span>
                      </span>
                      {slot.section.points.length > 0 && !isDetailed ? (
                        <span className="font-mono text-[10px] font-normal text-muted-foreground">
                          {slot.section.points.length} 条要点
                        </span>
                      ) : null}
                    </div>

                    {isDetailed && slot.section.points.length > 0 ? (
                      <div className="space-y-1.5 text-xs leading-relaxed text-foreground/90">
                        {shouldShowSummaryAbovePoints(slot.section) ? (
                          <p className="text-muted-foreground">
                            <HighlightText query={query} text={slot.section.summary} />
                          </p>
                        ) : null}
                        <ul className="space-y-1.5">
                          {slot.section.points.map((point, idx) => (
                            <li className="flex items-start gap-2" key={idx}>
                              <span
                                aria-hidden="true"
                                className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/60"
                              />
                              <span className="min-w-0 flex-1">
                                <HighlightText query={query} text={point} />
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : (
                      <p className="text-xs leading-relaxed text-foreground/85">
                        <HighlightText query={query} text={slot.section.summary} />
                      </p>
                    )}
                  </div>
                ),
              )}
            </div>

            {/* Modules, verified source paths & cross-ADR jumps */}
            <div className="flex flex-wrap items-start justify-between gap-4 border-t border-border/70 pt-3">
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-muted-foreground">
                  涉及模块与契约（点击反筛时间线）
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {adr.modules.map(m => (
                    <ModuleChip
                      active={moduleFilter === m}
                      key={m}
                      moduleId={m}
                      moduleMap={moduleMap}
                      onClick={() => { onToggleModule(m) }}
                    />
                  ))}
                  {adr.contracts.map(c => (
                    <ModuleChip
                      active={moduleFilter === c}
                      key={c}
                      moduleId={c}
                      moduleMap={moduleMap}
                      onClick={() => { onToggleModule(c) }}
                    />
                  ))}
                </div>
                {adr.paths.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {adr.paths.slice(0, 5).map(p => (
                      <SourceLink key={p} label={p} meta={meta} path={p} />
                    ))}
                  </div>
                ) : null}
              </div>

              {adr.refs.length > 0 || incomingRefs.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-muted-foreground">
                    关联已落地决策（点击直达）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {adr.refs.map(ref => {
                      const target = adrMap.get(ref.to)
                      const label = target?.title ?? ref.to
                      return (
                        <button
                          aria-label={`跳转到引用决策：${label}`}
                          className="inline-flex max-w-[260px] items-center gap-1 truncate rounded-md border border-info/30 bg-info/8 px-2 py-0.5 text-[11px] text-info transition-colors hover:bg-info/15 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          key={`out:${ref.to}`}
                          onClick={() => { onJumpToAdr(ref.to) }}
                          title={`引用：${label}`}
                          type="button"
                        >
                          <span aria-hidden="true" className="shrink-0">→</span>
                          <span className="truncate">{label}</span>
                        </button>
                      )
                    })}
                    {incomingRefs.map(sourceId => {
                      const src = adrMap.get(sourceId)
                      const label = src?.title ?? sourceId
                      return (
                        <button
                          aria-label={`跳转到反向引用决策：${label}`}
                          className="inline-flex max-w-[260px] items-center gap-1 truncate rounded-md border border-border bg-card px-2 py-0.5 text-[11px] text-foreground transition-colors hover:border-info hover:text-info outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          key={`in:${sourceId}`}
                          onClick={() => { onJumpToAdr(sourceId) }}
                          title={`被引用：${label}`}
                          type="button"
                        >
                          <span aria-hidden="true" className="shrink-0 text-muted-foreground">←</span>
                          <span className="truncate">{label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </TimelineItem>
  )
}
