import { Badge } from '@clinmesh/ui/components/badge'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import ClockIcon from 'kubai-icons-react/line/icons/clock'
import ExternalLinkIcon from 'kubai-icons-react/line/icons/external-link'
import FileTextIcon from 'kubai-icons-react/line/icons/file-text'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import type { DecisionCategory } from '../../../../scripts/extractors/extract-decisions.ts'
import type { RoadmapThemeId } from '../../../../scripts/extractors/extract-roadmap.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'

export function buildGitHubIssueUrl(issueNumber: number): string {
  return `https://github.com/CaiZongyuan/clinmesh/issues/${issueNumber}`
}

export const THEME_LABELS: Readonly<Record<RoadmapThemeId, string>> = {
  'clinical-his': '临床 HIS 与本体',
  'docs-ontology': '文档门户与体验',
  'agent-ops': 'Agent 与协议投影',
  'sim-eval-platform': '仿真评测与多端',
}

export const ADR_CATEGORY_ORDER: readonly DecisionCategory[] = [
  'architecture',
  'feature',
  'testing',
  'process',
  'simplification',
  'bug-fix',
]

export const ADR_CATEGORY_LABELS: Readonly<Record<DecisionCategory, string>> = {
  architecture: '系统架构',
  feature: '业务能力',
  testing: '测试验证',
  process: '研发治理',
  simplification: '简化收敛',
  'bug-fix': '缺陷根治',
}

export function StatusBadge({
  status,
  compact = false,
}: {
  readonly status: 'implemented' | 'planned'
  readonly compact?: boolean
}): React.JSX.Element {
  if (status === 'implemented') {
    return (
      <Badge className="gap-1 border-success/35" variant="success">
        <CheckCircle2Icon aria-hidden={true} className="size-3" />
        <span>{compact ? 'Implemented' : 'Implemented · 已实现'}</span>
      </Badge>
    )
  }
  return (
    <Badge className="gap-1 border-dashed border-warning/55" variant="warning">
      <ClockIcon aria-hidden={true} className="size-3" />
      <span>{compact ? 'Planned' : 'Planned · 规划中'}</span>
    </Badge>
  )
}

export function IssueLinkPill({
  issueNumber,
  className = '',
}: {
  readonly issueNumber: number
  readonly className?: string
}): React.JSX.Element {
  return (
    <a
      aria-label={`在 GitHub 打开 Issue #${issueNumber}`}
      className={`inline-flex items-center gap-1 rounded-md border border-info/35 bg-info/10 px-2 py-0.5 font-mono text-[11px] font-medium text-info transition-colors hover:border-info hover:bg-info/15 ${className}`}
      href={buildGitHubIssueUrl(issueNumber)}
      rel="noreferrer"
      target="_blank"
    >
      <span>Issue #{issueNumber}</span>
      <ExternalLinkIcon aria-hidden={true} className="size-3 opacity-80" />
    </a>
  )
}

export function PlannedDisclaimer({
  trackingLabel,
}: {
  readonly trackingLabel: string
}): React.JSX.Element {
  return (
    <div
      className="flex items-start gap-2 rounded-lg border border-dashed border-warning/55 bg-warning/10 p-3 text-xs text-foreground"
      role="note"
    >
      <ShieldAlertIcon aria-hidden={true} className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="space-y-0.5">
        <div className="font-semibold">规划中（Planned）— 尚未实施合入主干</div>
        <p className="text-muted-foreground">
          依据 docs/ROADMAP.md 规则，进入实施前须建立正式 spec Issue；当前追踪说明：{trackingLabel}。
        </p>
      </div>
    </div>
  )
}

export function GovernanceStrip({
  implementedAdrCount,
  productCapabilityCount,
  plannedCount,
  latestDate,
  meta,
}: {
  readonly implementedAdrCount: number
  readonly productCapabilityCount: number
  readonly plannedCount: number
  readonly latestDate: string
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <FileTextIcon aria-hidden={true} className="size-3.5 text-info" />
          单一事实隔离规则：
        </span>
        <span className="text-muted-foreground">
          仅{' '}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
            docs/ROADMAP.md
          </code>{' '}
          登记 <strong className="text-warning">Planned（{plannedCount} 项）</strong>，已实现能力以{' '}
          <strong className="text-success">
            PRODUCT / ARCHITECTURE（{implementedAdrCount} 篇已落地 ADR · {productCapabilityCount} 条业务线
            {latestDate !== '' ? ` · 截至 ${latestDate}` : ''}）
          </strong>{' '}
          为准。
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to="/docs/overview"
        >
          产品基线页
        </PortalLink>
        <SourceLink label="ROADMAP.md" meta={meta} path="docs/ROADMAP.md" />
        <SourceLink label="PRODUCT.md" meta={meta} path="docs/PRODUCT.md" />
      </div>
    </div>
  )
}
