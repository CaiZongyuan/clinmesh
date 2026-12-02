import type * as React from 'react'
import BugIcon from 'kubai-icons-react/line/icons/bug'
import FlaskConicalIcon from 'kubai-icons-react/line/icons/flask'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import Minimize2Icon from 'kubai-icons-react/line/icons/minimize'
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles'
import WorkflowIcon from 'kubai-icons-react/line/icons/workflow'
import type {
  DecisionCategory,
  DecisionModuleSummary,
  DecisionRecord,
} from '../../../../scripts/extractors/extract-decisions.ts'

export interface DecisionCategoryMeta {
  readonly key: DecisionCategory
  readonly label: string
  readonly shortLabel: string
  readonly icon: React.ComponentType<{ readonly className?: string; readonly 'aria-hidden'?: boolean }>
  readonly badgeClass: string
  readonly dotClass: string
  readonly borderAccentClass: string
}

export const CATEGORY_ORDER: readonly DecisionCategory[] = [
  'architecture',
  'feature',
  'bug-fix',
  'simplification',
  'process',
  'testing',
]

export const CATEGORY_META: Readonly<Record<DecisionCategory, DecisionCategoryMeta>> = {
  architecture: {
    key: 'architecture',
    label: '系统架构',
    shortLabel: '架构',
    icon: LayersIcon,
    badgeClass: 'border-info/30 bg-info/12 text-info',
    dotClass: 'bg-info',
    borderAccentClass: 'border-l-info',
  },
  feature: {
    key: 'feature',
    label: '业务能力',
    shortLabel: '功能',
    icon: SparklesIcon,
    badgeClass: 'border-success/30 bg-success/12 text-success',
    dotClass: 'bg-success',
    borderAccentClass: 'border-l-success',
  },
  'bug-fix': {
    key: 'bug-fix',
    label: '缺陷根治',
    shortLabel: '修复',
    icon: BugIcon,
    badgeClass: 'border-destructive/30 bg-destructive/12 text-destructive',
    dotClass: 'bg-destructive',
    borderAccentClass: 'border-l-destructive',
  },
  simplification: {
    key: 'simplification',
    label: '简化收敛',
    shortLabel: '简化',
    icon: Minimize2Icon,
    badgeClass: 'border-warning/35 bg-warning/15 text-warning',
    dotClass: 'bg-warning',
    borderAccentClass: 'border-l-warning',
  },
  process: {
    key: 'process',
    label: '研发治理',
    shortLabel: '流程',
    icon: WorkflowIcon,
    badgeClass: 'border-border bg-secondary text-secondary-foreground',
    dotClass: 'bg-muted-foreground',
    borderAccentClass: 'border-l-muted-foreground',
  },
  testing: {
    key: 'testing',
    label: '测试验证',
    shortLabel: '测试',
    icon: FlaskConicalIcon,
    badgeClass: 'border-primary/25 bg-primary/10 text-primary',
    dotClass: 'bg-primary',
    borderAccentClass: 'border-l-primary',
  },
}

const KNOWN_MONTH_THEMES: Readonly<Record<string, string>> = {
  '2026-08': '单仓底座、认证边界与 CLI 起步',
  '2026-09': '检验发布、模拟患者问诊与动作反馈',
  '2026-10': '影像病理、住院闭环、收费与 DRG 体系成型',
  '2026-11': '专科临床内核、质控门禁、同台介入与本体门户',
}

export function resolveMonthTheme(monthId: string): string {
  return KNOWN_MONTH_THEMES[monthId] ?? '系统架构与临床能力演进'
}

export function CategoryBadge({
  category,
  compact = false,
}: {
  readonly category: DecisionCategory
  readonly compact?: boolean
}): React.JSX.Element {
  const meta = CATEGORY_META[category]
  const Icon = meta.icon
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${meta.badgeClass}`}
    >
      <Icon aria-hidden={true} className="size-3 shrink-0" />
      <span>{compact ? meta.shortLabel : meta.label}</span>
    </span>
  )
}

export function ModuleChip({
  moduleId,
  moduleMap,
  onClick,
  active = false,
}: {
  readonly moduleId: string
  readonly moduleMap: ReadonlyMap<string, DecisionModuleSummary>
  readonly onClick?: () => void
  readonly active?: boolean
}): React.JSX.Element {
  const info = moduleMap.get(moduleId)
  const label = info?.shortLabel ?? moduleId
  const isHistorical = info !== undefined && !info.exists
  const titleText = isHistorical
    ? `${info.label}（历史引用，已从当前仓库剥离）`
    : (info?.label ?? moduleId)

  const stateClass = active
    ? 'border-info bg-info/15 text-info font-semibold'
    : isHistorical
      ? 'border-dashed border-border bg-muted/40 text-muted-foreground hover:border-info/50 hover:text-info'
      : 'border-border bg-muted/50 text-foreground/85 hover:border-info/50 hover:text-info'

  if (onClick !== undefined) {
    return (
      <button
        aria-label={`按模块 ${label} 筛选时间线`}
        aria-pressed={active}
        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${stateClass}`}
        onClick={onClick}
        title={titleText}
        type="button"
      >
        <span>{label}</span>
        {isHistorical ? <span className="text-[10px] opacity-70">历史</span> : null}
      </button>
    )
  }

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${stateClass}`}
      title={titleText}
    >
      <span>{label}</span>
      {isHistorical ? <span className="text-[10px] opacity-70">历史</span> : null}
    </span>
  )
}

const SECTION_LABELS: readonly { readonly key: keyof DecisionRecord['sections']; readonly label: string }[] = [
  { key: 'problem', label: '问题与动机' },
  { key: 'decision', label: '核心决议' },
  { key: 'alternatives', label: '备选方案' },
  { key: 'consequences', label: '后果与代价' },
]

export function matchesDecisionQuery(adr: DecisionRecord, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') return true
  if (adr.title.toLowerCase().includes(q)) return true
  if (adr.portalTitle !== undefined && adr.portalTitle.toLowerCase().includes(q)) return true
  if (adr.id.toLowerCase().includes(q)) return true
  if (adr.date.includes(q)) return true
  if (adr.modules.some(m => m.toLowerCase().includes(q))) return true
  if (adr.contracts.some(c => c.toLowerCase().includes(q))) return true
  if (adr.paths.some(p => p.toLowerCase().includes(q))) return true
  if (adr.issues.some(n => `#${n}`.includes(q) || String(n) === q)) return true

  for (const { key } of SECTION_LABELS) {
    const sec = adr.sections[key]
    if (sec === undefined) continue
    if (sec.summary.toLowerCase().includes(q)) return true
    if (sec.points.some(pt => pt.toLowerCase().includes(q))) return true
  }
  return false
}

export function findDecisionSearchSnippet(adr: DecisionRecord, rawQuery: string): string | null {
  const q = rawQuery.trim().toLowerCase()
  if (q === '' || adr.title.toLowerCase().includes(q)) return null

  for (const { key, label } of SECTION_LABELS) {
    const sec = adr.sections[key]
    if (sec === undefined) continue
    const candidates = [sec.summary, ...sec.points]
    for (const text of candidates) {
      const idx = text.toLowerCase().indexOf(q)
      if (idx !== -1) {
        const start = Math.max(0, idx - 24)
        const end = Math.min(text.length, idx + q.length + 56)
        return `${label}：${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
      }
    }
  }
  return null
}
