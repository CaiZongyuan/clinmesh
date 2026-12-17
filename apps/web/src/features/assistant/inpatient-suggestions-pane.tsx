import type { AgentPendingApproval } from '@clinmesh/contracts/agent-sessions'
import type { InpatientWardMonitoringOverview } from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  HeartPulseIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import { ClinicianApprovalCard } from './assistant-turn-components.tsx'
import type { InpatientCopilotSnapshot } from './inpatient-copilot-data.ts'
import {
  deriveInpatientRedlines,
  deriveInpatientSuggestions,
  type InpatientSuggestionCard,
} from './inpatient-suggestions-model.ts'
import { MarkdownRenderer } from './markdown-renderer.tsx'

export interface InpatientAiBriefView {
  readonly activityLabel: string | null
  readonly content: string
  readonly errorText: string | null
  readonly generatedAt: string | null
  readonly isRunning: boolean
  readonly kind: 'ward' | 'bedside'
}

const EMPTY_FLAG_MAP: Readonly<Record<string, boolean>> = {}
const WARD_GROUP_PAGE_SIZE = 5
type WardSuggestionFilter = 'all' | 'critical' | 'escalation' | 'decision' | 'discharge'

export function InpatientSuggestionsPane({
  approvalPending,
  brief = null,
  onAskAi,
  onClearBrief,
  onGenerateBrief,
  onOpenChat,
  onResolveApproval,
  pendingApprovals,
  snapshot,
  wardOverview,
  zh,
}: {
  approvalPending: boolean
  brief?: InpatientAiBriefView | null | undefined
  onAskAi: (prompt: string) => void
  onClearBrief?: (() => void) | undefined
  onGenerateBrief?: ((prompt: string, kind: 'ward' | 'bedside') => void) | undefined
  onOpenChat?: (() => void) | undefined
  onResolveApproval: (approvalId: string, approved: boolean) => void
  pendingApprovals: readonly AgentPendingApproval[]
  snapshot: InpatientCopilotSnapshot | null
  wardOverview: InpatientWardMonitoringOverview | null
  zh: boolean
}): React.JSX.Element {
  const t = (cnText: string, enText: string) => (zh ? cnText : enText)
  const scopeKey = snapshot?.admissionId ?? '__ward__'
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const [briefCollapsed, setBriefCollapsed] = useState(false)
  const [wardFilter, setWardFilter] = useState<WardSuggestionFilter>('all')
  const [stableExpanded, setStableExpanded] = useState(false)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null)

  const adoptedMap = useInpatientCopilotBridgeStore(
    state => state.adoptedIdsByAdmission[scopeKey] ?? EMPTY_FLAG_MAP,
  )
  const dismissedMap = useInpatientCopilotBridgeStore(
    state => state.dismissedIdsByAdmission[scopeKey] ?? EMPTY_FLAG_MAP,
  )
  const writeBlocked = useInpatientCopilotBridgeStore(state => state.writeBlocked)

  const redlines = useMemo(() => deriveInpatientRedlines(snapshot, zh), [snapshot, zh])
  const cards = useMemo(
    () => deriveInpatientSuggestions({ adoptedMap, dismissedMap, snapshot, wardOverview, zh }),
    [adoptedMap, dismissedMap, snapshot, wardOverview, zh],
  )

  const activeCards = cards.filter(c => c.status !== 'dismissed')
  const dismissedCards = cards.filter(c => c.status === 'dismissed')

  const wardGroups = useMemo(() => {
    const critical = activeCards.filter(c => c.severity === 'critical')
    const warning = activeCards.filter(c => c.severity === 'warning' || c.severity === 'info')
    const stable = activeCards.filter(c => c.severity === 'success')
    const escalation = activeCards.filter(c => c.hasEscalation === true)
    const decision = activeCards.filter(c => c.hasPendingDecision === true)
    return { critical, decision, escalation, stable, warning }
  }, [activeCards])

  const filteredWardCards = useMemo(() => {
    switch (wardFilter) {
      case 'critical':
        return wardGroups.critical
      case 'escalation':
        return wardGroups.escalation
      case 'decision':
        return wardGroups.decision
      case 'discharge':
        return wardGroups.stable
      default:
        return activeCards
    }
  }, [activeCards, wardFilter, wardGroups])

  const stageActionLabel = (stage: InpatientSuggestionCard['stage'], compact: boolean) => {
    if (stage === 'surgery') return compact ? t('手术决策', 'Surgery') : t('前往手术决策', 'Open Surgery')
    if (stage === 'orders') return compact ? t('医嘱', 'Orders') : t('前往诊断医嘱', 'Open Orders')
    if (stage === 'investigations') return compact ? t('检验', 'Labs') : t('前往检验检查', 'Open Labs')
    if (stage === 'discharge') return compact ? t('出院评估', 'Discharge') : t('前往出院评估', 'Open Discharge')
    return compact ? t('床旁监护', 'Monitor') : t('前往床旁监护', 'Open Monitoring')
  }

  const renderWardPriorityCard = (card: InpatientSuggestionCard, layout: 'critical' | 'compact') => {
    const isExpanded = expandedCardId === card.id
    if (layout === 'critical') {
      return (
        <div
          key={card.id}
          className="space-y-1.5 rounded-lg border border-destructive/45 bg-card p-2 transition-colors"
          data-suggestion-status={card.status}
          data-ward-tier="critical"
        >
          <div className="flex items-start justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              {card.priorityLabel ? (
                <Badge
                  className="shrink-0 border-destructive/50 bg-destructive/15 px-1.5 text-[10px] tabular-nums text-destructive"
                  data-testid="inpatient-suggestion-priority"
                  variant="outline"
                >
                  <ShieldAlertIcon aria-hidden="true" className="mr-0.5 size-2.5" />
                  {card.priorityLabel}
                </Badge>
              ) : null}
              <span className="min-w-0 truncate font-semibold text-foreground" title={card.title}>
                {card.title}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Badge className="text-[10px]" variant="destructive">
                {t('高危干预', 'Critical')}
              </Badge>
              <Button
                aria-label={t('暂不处理此建议', 'Dismiss suggestion')}
                className="size-5 text-muted-foreground"
                size="icon-xs"
                title={t('暂不处理', 'Dismiss')}
                type="button"
                variant="ghost"
                onClick={() => useInpatientCopilotBridgeStore.getState().setSuggestionDismissed(scopeKey, card.id, true)}
              >
                <XIcon aria-hidden="true" className="size-3" />
              </Button>
            </div>
          </div>

          <p className="text-[11px] leading-snug text-muted-foreground">{card.rationale}</p>

          <div className="flex items-center justify-between gap-1.5 pt-0.5">
            <Button
              className="h-6 gap-1 border-destructive/45 bg-destructive/10 px-2 text-[11px] text-destructive hover:bg-destructive/15"
              size="xs"
              type="button"
              variant="outline"
              onClick={() => handlePrimaryAction(card)}
            >
              <span>{stageActionLabel(card.stage, false)}</span>
              <ArrowRightIcon aria-hidden="true" className="size-3" />
            </Button>

            <Button
              aria-label={t('AI 深入分析', 'Ask AI')}
              className="size-6 border-info/35 bg-info/5 text-info hover:bg-info/15"
              size="icon-xs"
              title={t('AI 深入分析', 'Ask AI')}
              type="button"
              variant="outline"
              onClick={() => onAskAi(card.askPrompt)}
            >
              <SparklesIcon aria-hidden="true" className="size-3" />
            </Button>
          </div>
        </div>
      )
    }

    return (
      <div
        key={card.id}
        className={cn(
          'space-y-1 rounded-lg border bg-card px-2.5 py-2 transition-colors',
          card.severity === 'warning'
            ? 'border-warning/45'
            : card.severity === 'success'
              ? 'border-success/35'
              : 'border-border',
        )}
        data-suggestion-status={card.status}
        data-ward-tier={card.severity === 'success' ? 'stable' : 'warning'}
      >
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {card.priorityLabel ? (
              <Badge
                className={cn(
                  'shrink-0 px-1.5 text-[10px] tabular-nums',
                  card.severity === 'warning'
                    ? 'border-warning/50 bg-warning/15 text-warning'
                    : card.severity === 'success'
                      ? 'border-success/40 bg-success/10 text-success'
                      : 'border-info/40 bg-info/10 text-info',
                )}
                data-testid="inpatient-suggestion-priority"
                variant="outline"
              >
                {card.priorityLabel}
              </Badge>
            ) : null}
            <span className="min-w-0 flex-1 truncate font-semibold text-foreground" title={card.title}>
              {card.title}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              className={cn(
                'h-6 gap-0.5 px-1.5 text-[11px]',
                card.severity === 'warning' && 'border-warning/45 text-warning hover:bg-warning/10',
                card.severity === 'success' && 'border-success/45 text-success hover:bg-success/10',
              )}
              size="xs"
              type="button"
              variant="outline"
              onClick={() => handlePrimaryAction(card)}
            >
              <span>{stageActionLabel(card.stage, true)}</span>
              <ArrowRightIcon aria-hidden="true" className="size-2.5" />
            </Button>
            <Button
              aria-label={t('AI 深入分析', 'Ask AI')}
              className="size-6 border-info/35 bg-info/5 text-info hover:bg-info/15"
              size="icon-xs"
              title={t('AI 深入分析', 'Ask AI')}
              type="button"
              variant="outline"
              onClick={() => onAskAi(card.askPrompt)}
            >
              <SparklesIcon aria-hidden="true" className="size-3" />
            </Button>
            <Button
              aria-label={t('暂不处理此建议', 'Dismiss suggestion')}
              className="size-5 text-muted-foreground"
              size="icon-xs"
              title={t('暂不处理', 'Dismiss')}
              type="button"
              variant="ghost"
              onClick={() => useInpatientCopilotBridgeStore.getState().setSuggestionDismissed(scopeKey, card.id, true)}
            >
              <XIcon aria-hidden="true" className="size-3" />
            </Button>
          </div>
        </div>

        <Button
          aria-expanded={isExpanded}
          className="h-auto w-full justify-start p-0 text-left text-[11px] font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => setExpandedCardId(prev => (prev === card.id ? null : card.id))}
        >
          <span className={cn('min-w-0 flex-1', isExpanded ? 'whitespace-normal leading-relaxed' : 'truncate')}>
            {card.rationale}
          </span>
        </Button>

        {isExpanded ? (
          <p className="rounded bg-muted/30 px-2 py-1 text-[10.5px] tabular-nums text-foreground/85">
            {card.evidence}
          </p>
        ) : null}
      </div>
    )
  }

  const renderWardGroupWithCap = (
    groupKey: string,
    groupCards: readonly InpatientSuggestionCard[],
    layout: 'critical' | 'compact',
  ) => {
    if (groupCards.length === 0) return null
    const expanded = Boolean(expandedGroups[groupKey])
    const visible = expanded ? groupCards : groupCards.slice(0, WARD_GROUP_PAGE_SIZE)
    const remaining = groupCards.length - visible.length
    return (
      <div className="space-y-1.5">
        {visible.map(card => renderWardPriorityCard(card, layout))}
        {groupCards.length > WARD_GROUP_PAGE_SIZE ? (
          <Button
            className="h-6 w-full gap-1 border-dashed text-[11px] text-muted-foreground hover:text-foreground"
            data-testid={`ward-group-expand-${groupKey}`}
            size="xs"
            type="button"
            variant="outline"
            onClick={() => setExpandedGroups(prev => ({ ...prev, [groupKey]: !prev[groupKey] }))}
          >
            {expanded ? (
              <>
                <ChevronUpIcon aria-hidden="true" className="size-3" />
                <span>{t(`收起至前 ${WARD_GROUP_PAGE_SIZE} 床`, `Show top ${WARD_GROUP_PAGE_SIZE}`)}</span>
              </>
            ) : (
              <>
                <ChevronDownIcon aria-hidden="true" className="size-3" />
                <span>{t(`展开其余 ${remaining} 床`, `Show ${remaining} more bed(s)`)}</span>
              </>
            )}
          </Button>
        ) : null}
      </div>
    )
  }

  const handlePrimaryAction = (card: InpatientSuggestionCard) => {
    const bridge = useInpatientCopilotBridgeStore.getState()
    if (card.actionKind === 'ack-round' && card.admissionId && card.sbarDraft) {
      if (writeBlocked) return
      bridge.requestInpatientAction({
        admissionId: card.admissionId,
        kind: 'ack-round',
        sbarSummary: card.sbarDraft,
        suggestionId: card.id,
      })
      return
    }
    if (card.actionKind === 'open-stage' && card.admissionId && card.stage) {
      bridge.requestInpatientAction({
        admissionId: card.admissionId,
        kind: 'open-stage',
        stage: card.stage,
        suggestionId: card.id,
      })
      return
    }
    if (card.actionKind === 'select-admission' && card.admissionId) {
      bridge.requestInpatientAction({
        admissionId: card.admissionId,
        kind: 'select-admission',
        stage: card.stage ?? 'monitoring',
        suggestionId: card.id,
      })
      return
    }
    onAskAi(card.askPrompt)
  }

  const buildBriefPrompt = (): { kind: 'ward' | 'bedside'; prompt: string } => {
    if (snapshot) {
      return {
        kind: 'bedside',
        prompt: t(
          `请针对 ${snapshot.bedName} ${snapshot.patientName}（${snapshot.primaryDiagnosisDisplay ?? '在院患者'}）直接输出一份精炼的「床旁查房研判摘要」（严禁寒暄，控制在 300 字以内），固定按三段 Markdown 归纳：\n1. **病情演变结论**（生命体征、MEWS、出入量与关键检验变化）\n2. **安全红线与风险归因**\n3. **今日查房处置清单**（医嘱、检查、手术或出院下一步要点）`,
          `Output a concise bedside rounding summary for ${snapshot.bedName} ${snapshot.patientName} (under 200 words, no preamble) in 3 Markdown sections: 1) **Clinical Trajectory**, 2) **Safety Redlines & Drivers**, 3) **Today's Action List**.`,
        ),
      }
    }
    const wardLines = cards.map(
      card => `- ${card.priorityLabel ? `${card.priorityLabel} ` : ''}${card.title}（${card.evidence}）：${card.rationale}`,
    )
    return {
      kind: 'ward',
      prompt: t(
        `请读取当前病区全景监护数据（inpatient.ward-monitoring.read），直接输出一份精炼的「全病区查房巡检简报」（严禁寒暄，控制在 300 字以内），固定按三段 Markdown 归纳：\n1. **病区整体态势**（一句话总结在床/高危/待决策/待回应上报情况）\n2. **查房优先级清单**（按 P1→P2→P3 逐床列出床号姓名、核心异常指标与 1 句首要动作）\n3. **今日必查安全红线**（合并列举全病区需拦截的药物、容量或肾功能风险）${wardLines.length > 0 ? `\n\n当前病区实时摘要：\n${wardLines.join('\n')}` : ''}`,
        `Read current ward telemetry (inpatient.ward-monitoring.read) and output a concise "Ward Rounding Brief" (under 200 words, no preamble) in 3 Markdown sections: 1) **Ward Status**, 2) **Priority Bed List** (P1->P3 with core alert & first action), 3) **Key Safety Redlines**.`,
      ),
    }
  }

  const triggerInPlaceBrief = () => {
    const { kind, prompt } = buildBriefPrompt()
    setBriefCollapsed(false)
    if (onGenerateBrief) {
      onGenerateBrief(prompt, kind)
      scrollContainerRef.current?.scrollTo({ behavior: 'smooth', top: 0 })
    } else {
      onAskAi(prompt)
    }
  }

  return (
    <div
      ref={scrollContainerRef}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-3 text-xs"
      data-testid="inpatient-suggestions-pane"
    >
      {/* 1. In-place High-Risk Approval Cards (strict data-agent-confirm gate) */}
      {pendingApprovals.length > 0 ? (
        <div className="mb-3 flex flex-col gap-2" data-testid="inpatient-suggestions-approvals">
          {pendingApprovals.map(approval => (
            <ClinicianApprovalCard
              approval={approval}
              key={approval.approvalId}
              onDecision={onResolveApproval}
              pending={approvalPending}
              zh={zh}
            />
          ))}
        </div>
      ) : null}

      {/* 2. Context Summary Banner */}
      <div className="mb-3 rounded-lg border border-border bg-muted/25 px-3 py-2">
        {snapshot ? (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                <HeartPulseIcon aria-hidden="true" className="size-3.5 text-info" />
                <span>{snapshot.bedName} · {snapshot.patientName}</span>
              </div>
              {snapshot.latestMews ? (
                <Badge
                  className="text-[10px] tabular-nums"
                  variant={snapshot.latestMews.total >= 4 ? 'destructive' : snapshot.latestMews.total >= 2 ? 'warning' : 'success'}
                >
                  MEWS {snapshot.latestMews.total}
                </Badge>
              ) : null}
            </div>
            <p className="truncate text-[11px] text-muted-foreground">
              {snapshot.primaryDiagnosisDisplay ?? t('待完善住院诊断', 'Primary diagnosis pending')}
              {snapshot.latestVital
                ? ` · HR ${snapshot.latestVital.pulseBpm} · SpO₂ ${snapshot.latestVital.oxygenSaturationPct}%`
                : ''}
            </p>
          </div>
        ) : (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-foreground">
              <div className="flex items-center gap-1.5">
                <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                <span>{t('全病区实时查房雷达', 'Ward live rounding radar')}</span>
                {wardOverview ? (
                  <Badge className="text-[10px] tabular-nums" variant="info">
                    {t(`在床 ${wardOverview.summary.occupiedBeds} 床`, `${wardOverview.summary.occupiedBeds} occupied`)}
                  </Badge>
                ) : null}
              </div>
              {!brief ? (
                <Button
                  className="h-6 gap-1 border-info/40 bg-card px-2 text-[11px] font-medium text-info hover:bg-info/10"
                  data-testid="inpatient-generate-brief-btn"
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={triggerInPlaceBrief}
                >
                  <SparklesIcon aria-hidden="true" className="size-3" />
                  <span>{t('生成巡检简报', 'Ward brief')}</span>
                </Button>
              ) : null}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t('按高危预警 → 待决策/上报 → 平稳待出院自动排序今日查房优先级，可在当前区域原位归纳巡检简报。', 'Ranks beds by high risk, pending decisions/escalations, and discharge readiness with in-place AI brief synthesis.')}
            </p>
          </div>
        )}
      </div>

      {/* 2b. In-Place AI Rounding Brief Summary Card (stays inside Smart Suggestions, never jumps to Chat) */}
      {brief ? (
        <section
          className="mb-3 space-y-2 rounded-lg border border-info/40 bg-info/5 p-2.5"
          data-testid="inpatient-ai-brief-card"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              {brief.isRunning ? (
                <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
              ) : (
                <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
              )}
              <h3 className="min-w-0 truncate text-xs font-semibold text-foreground">
                {brief.kind === 'ward'
                  ? t('AI 全病区查房巡检简报', 'AI Ward Rounding Brief')
                  : t('AI 床旁完整查房研判', 'AI Bedside Rounding Brief')}
              </h3>
              <Badge className="shrink-0 text-[10px]" variant={brief.isRunning ? 'info' : 'success'}>
                {brief.isRunning ? t('正在归纳…', 'Synthesizing…') : t('已归纳', 'Ready')}
              </Badge>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                aria-label={t('重新生成简报', 'Regenerate brief')}
                className="size-6 text-muted-foreground hover:text-foreground"
                disabled={brief.isRunning}
                size="icon-xs"
                title={t('重新生成', 'Regenerate')}
                type="button"
                variant="ghost"
                onClick={triggerInPlaceBrief}
              >
                <RotateCcwIcon aria-hidden="true" className="size-3" />
              </Button>
              <Button
                aria-label={briefCollapsed ? t('展开简报', 'Expand brief') : t('收起简报', 'Collapse brief')}
                className="size-6 text-muted-foreground hover:text-foreground"
                size="icon-xs"
                title={briefCollapsed ? t('展开', 'Expand') : t('收起', 'Collapse')}
                type="button"
                variant="ghost"
                onClick={() => setBriefCollapsed(prev => !prev)}
              >
                {briefCollapsed ? <ChevronDownIcon aria-hidden="true" className="size-3" /> : <ChevronUpIcon aria-hidden="true" className="size-3" />}
              </Button>
              {onClearBrief ? (
                <Button
                  aria-label={t('关闭简报卡片', 'Close brief card')}
                  className="size-6 text-muted-foreground hover:text-foreground"
                  size="icon-xs"
                  title={t('关闭', 'Close')}
                  type="button"
                  variant="ghost"
                  onClick={onClearBrief}
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </Button>
              ) : null}
            </div>
          </div>

          {!briefCollapsed ? (
            <div className="space-y-2">
              {brief.isRunning ? (
                <p className="text-[11px] text-info" data-testid="inpatient-ai-brief-status">
                  {brief.activityLabel ?? t('正在结合实时床位监护与临床数据归纳要点…', 'Synthesizing live ward telemetry and clinical findings…')}
                </p>
              ) : null}

              {brief.content.length > 0 ? (
                <div
                  className="max-h-72 overflow-y-auto rounded-md border border-border/80 bg-card px-2.5 py-2 text-foreground [&_.cm-md-prose]:text-xs [&_.cm-md-prose]:leading-relaxed"
                  data-testid="inpatient-ai-brief-content"
                >
                  <MarkdownRenderer content={brief.content} zh={zh} />
                </div>
              ) : brief.errorText ? (
                <p className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
                  {brief.errorText}
                </p>
              ) : null}

              {!brief.isRunning && onOpenChat ? (
                <div className="flex items-center justify-end gap-1.5 pt-0.5">
                  <Button
                    className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    data-testid="inpatient-ai-brief-open-chat"
                    size="xs"
                    type="button"
                    variant="ghost"
                    onClick={onOpenChat}
                  >
                    <MessageSquareIcon aria-hidden="true" className="size-3" />
                    <span>{t('在 AI 助手中继续追问', 'Continue in AI chat')}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* 3. Deterministic Safety Redlines */}
      {redlines.length > 0 ? (
        <section className="mb-3 space-y-2" data-testid="inpatient-safety-redlines">
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase text-destructive">
              <ShieldAlertIcon aria-hidden="true" className="size-3.5" />
              <span>{t(`临床安全红线 (${redlines.length})`, `Safety Redlines (${redlines.length})`)}</span>
            </h3>
          </div>
          {redlines.map(redline => (
            <div
              key={redline.id}
              className={cn(
                'space-y-1.5 rounded-lg border p-2.5',
                redline.severity === 'critical'
                  ? 'border-destructive/50 bg-destructive/10'
                  : 'border-warning/50 bg-warning/10',
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <p className={cn(
                  'font-semibold leading-snug',
                  redline.severity === 'critical' ? 'text-destructive' : 'text-warning',
                )}>
                  {redline.title}
                </p>
                <Badge
                  className="shrink-0 text-[10px]"
                  variant={redline.severity === 'critical' ? 'destructive' : 'warning'}
                >
                  {redline.severity === 'critical' ? t('红线拦截', 'Blocker') : t('警示', 'Caution')}
                </Badge>
              </div>
              <p className="text-[11px] font-medium tabular-nums text-foreground/90">{redline.evidence}</p>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{redline.guidance}</p>
              <div className="flex justify-end pt-0.5">
                <Button
                  className="h-6 gap-1 border-info/40 bg-card px-2 text-[11px] text-info hover:bg-info/10"
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={() => onAskAi(redline.askPrompt)}
                >
                  <SparklesIcon aria-hidden="true" className="size-3" />
                  <span>{t('AI 核查医嘱冲突', 'AI audit orders')}</span>
                </Button>
              </div>
            </div>
          ))}
        </section>
      ) : null}

      {/* 4. Actionable Rounding & Workflow Suggestions */}
      <section className="space-y-2" data-testid="inpatient-suggestions-list">
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] font-semibold uppercase text-muted-foreground">
            {snapshot
              ? t('智能查房与路径建议', 'Rounding & Pathway Suggestions')
              : t('全病区查房优先级队列', 'Ward Rounding Priority Queue')}
          </h3>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {t(`${activeCards.filter(c => c.status === 'pending').length} 项待处理`, `${activeCards.filter(c => c.status === 'pending').length} pending`)}
          </span>
        </div>

        {!snapshot && activeCards.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1" data-testid="ward-suggestions-filter">
            {(
              [
                { count: activeCards.length, id: 'all', label: t('全部', 'All') },
                { count: wardGroups.critical.length, id: 'critical', label: t('高危', 'Critical') },
                { count: wardGroups.escalation.length, id: 'escalation', label: t('护理升级', 'Escalations') },
                { count: wardGroups.decision.length, id: 'decision', label: t('待决策', 'Decisions') },
                { count: wardGroups.stable.length, id: 'discharge', label: t('拟出院', 'Discharge') },
              ] as const
            ).map(pill => (
              <Button
                key={pill.id}
                aria-pressed={wardFilter === pill.id}
                className={cn(
                  'h-6 gap-1 rounded-full px-2 text-[11px] tabular-nums',
                  wardFilter === pill.id
                    ? 'border-info/50 bg-info/15 font-medium text-info hover:bg-info/20'
                    : 'text-muted-foreground hover:text-foreground',
                )}
                data-testid={`ward-filter-pill-${pill.id}`}
                size="xs"
                type="button"
                variant="outline"
                onClick={() => setWardFilter(pill.id)}
              >
                <span>{pill.label}</span>
                <span className="opacity-80">{pill.count}</span>
              </Button>
            ))}
          </div>
        ) : null}

        {activeCards.length === 0 ? (
          <div className="rounded-lg border border-dashed px-3 py-5 text-center text-muted-foreground">
            {snapshot
              ? t('当前床位无待处理异常建议，可点击下方按钮由 AI 生成完整查房病程。', 'No pending alerts for this bed. Ask AI below for a full rounding summary.')
              : t('当前病区暂无在床患者记录。', 'No occupied beds in this ward.')}
          </div>
        ) : !snapshot ? (
          wardFilter !== 'all' ? (
            filteredWardCards.length === 0 ? (
              <div className="rounded-lg border border-dashed px-3 py-4 text-center text-[11px] text-muted-foreground">
                {t('当前分类暂无符合床位。', 'No beds in this category.')}
              </div>
            ) : (
              renderWardGroupWithCap(
                `filtered-${wardFilter}`,
                filteredWardCards,
                wardFilter === 'critical' ? 'critical' : 'compact',
              )
            )
          ) : (
            <div className="space-y-2">
              {renderWardGroupWithCap('critical', wardGroups.critical, 'critical')}
              {renderWardGroupWithCap('warning', wardGroups.warning, 'compact')}

              {wardGroups.stable.length > 0 ? (
                <div className="space-y-1.5">
                  <Button
                    aria-expanded={stableExpanded}
                    className="h-9 w-full justify-between border-success/35 bg-success/5 px-2.5 text-xs font-medium text-foreground hover:bg-success/10"
                    data-testid="ward-stable-beds-toggle"
                    size="sm"
                    type="button"
                    variant="outline"
                    onClick={() => setStableExpanded(prev => !prev)}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {stableExpanded ? (
                        <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                      ) : (
                        <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                      )}
                      <span className="truncate">{t('体征平稳 · 可评估出院', 'Stable · discharge ready')}</span>
                      <Badge className="shrink-0 text-[10px] tabular-nums" variant="success">
                        {t(`${wardGroups.stable.length} 床`, `${wardGroups.stable.length}`)}
                      </Badge>
                    </span>
                    <span className="shrink-0 text-[11px] font-normal text-muted-foreground">
                      {stableExpanded ? t('收起', 'Hide') : t('展开查看', 'Expand')}
                    </span>
                  </Button>
                  {stableExpanded ? renderWardGroupWithCap('stable', wardGroups.stable, 'compact') : null}
                </div>
              ) : null}
            </div>
          )
        ) : (
          activeCards.map((card) => {
            const isReconciled = card.status === 'reconciled'
            const readOnlyDisabled = card.actionKind === 'ack-round' && (snapshot?.readOnly === true || writeBlocked)
            return (
              <div
                key={card.id}
                className={cn(
                  'space-y-2 rounded-lg border bg-card p-2.5 transition-colors',
                  isReconciled
                    ? 'border-success/40 bg-success/5'
                    : card.severity === 'critical'
                      ? 'border-destructive/45'
                      : card.severity === 'warning'
                        ? 'border-warning/45'
                        : 'border-border',
                )}
                data-suggestion-status={card.status}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-1.5">
                    {card.priorityLabel ? (
                      <Badge
                        className={cn(
                          'mt-0.5 shrink-0 px-1.5 text-[10px] tabular-nums',
                          card.severity === 'critical'
                            ? 'border-destructive/50 bg-destructive/15 text-destructive'
                            : card.severity === 'warning'
                              ? 'border-warning/50 bg-warning/15 text-warning'
                              : card.severity === 'success'
                                ? 'border-success/40 bg-success/10 text-success'
                                : 'border-info/40 bg-info/10 text-info',
                        )}
                        data-testid="inpatient-suggestion-priority"
                        variant="outline"
                      >
                        {card.severity === 'critical' ? <ShieldAlertIcon aria-hidden="true" className="mr-0.5 size-2.5" /> : null}
                        {card.priorityLabel}
                      </Badge>
                    ) : null}
                    <span className="font-semibold leading-snug text-foreground">{card.title}</span>
                  </div>
                  {isReconciled ? (
                    <Badge className="shrink-0 gap-1 text-[10px]" variant="success">
                      <CheckIcon aria-hidden="true" className="size-2.5" />
                      {t('已写入查房 ✓', 'Recorded ✓')}
                    </Badge>
                  ) : (
                    <Badge
                      className="shrink-0 text-[10px]"
                      variant={
                        card.severity === 'critical'
                          ? 'destructive'
                          : card.severity === 'warning'
                            ? 'warning'
                            : card.severity === 'success'
                              ? 'success'
                              : 'info'
                      }
                    >
                      {card.category === 'rounding'
                        ? t('查房回应', 'Round note')
                        : card.category === 'decision'
                          ? t('决策核查', 'Decision')
                          : card.category === 'safety'
                            ? t('高危干预', 'Intervention')
                            : card.category === 'discharge'
                              ? t('出院评估', 'Discharge')
                              : t('病区巡检', 'Ward')}
                    </Badge>
                  )}
                </div>

                <p className="text-[11px] leading-relaxed text-muted-foreground">{card.rationale}</p>

                <div className="rounded-md border border-border/70 bg-muted/25 px-2 py-1.5 text-[11px] text-foreground/90">
                  {card.evidence}
                </div>

                {card.sbarDraft && !isReconciled ? (
                  <p className="rounded-md border border-info/30 bg-info/5 px-2 py-1.5 text-[11px] leading-relaxed text-foreground">
                    {card.sbarDraft}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!isReconciled ? (
                      <Button
                        className={cn(
                          'h-6 gap-1 px-2 text-[11px]',
                          card.actionKind === 'ack-round' && 'border-success/50 bg-success/10 text-success hover:bg-success/20',
                        )}
                        data-testid={card.actionKind === 'ack-round' ? 'inpatient-suggestion-adopt-round' : undefined}
                        disabled={readOnlyDisabled}
                        size="xs"
                        type="button"
                        variant="outline"
                        onClick={() => handlePrimaryAction(card)}
                      >
                        {card.actionKind === 'ack-round' ? (
                          <>
                            <CheckIcon aria-hidden="true" className="size-3" />
                            <span>{t('一键采纳并写入查房', 'Adopt & record round')}</span>
                          </>
                        ) : (
                          <>
                            <span>
                              {card.stage === 'surgery'
                                ? t('前往手术决策', 'Open Surgery')
                                : card.stage === 'orders'
                                  ? t('前往诊断医嘱', 'Open Orders')
                                  : card.stage === 'investigations'
                                    ? t('前往检验检查', 'Open Labs')
                                    : card.stage === 'discharge'
                                      ? t('前往出院评估', 'Open Discharge')
                                      : t('前往床旁监护', 'Open Monitoring')}
                            </span>
                            <ArrowRightIcon aria-hidden="true" className="size-3" />
                          </>
                        )}
                      </Button>
                    ) : null}

                    <Button
                      className="h-6 gap-1 border-info/35 bg-info/5 px-2 text-[11px] text-info hover:bg-info/15"
                      size="xs"
                      type="button"
                      variant="outline"
                      onClick={() => onAskAi(card.askPrompt)}
                    >
                      <SparklesIcon aria-hidden="true" className="size-3" />
                      <span>{t('AI 深入分析', 'Ask AI')}</span>
                    </Button>
                  </div>

                  {!isReconciled ? (
                    <Button
                      aria-label={t('暂不处理此建议', 'Dismiss suggestion')}
                      className="size-6 text-muted-foreground"
                      size="icon-xs"
                      title={t('暂不处理', 'Dismiss')}
                      type="button"
                      variant="ghost"
                      onClick={() => useInpatientCopilotBridgeStore.getState().setSuggestionDismissed(scopeKey, card.id, true)}
                    >
                      <XIcon aria-hidden="true" className="size-3" />
                    </Button>
                  ) : null}
                </div>
              </div>
            )
          })
        )}

        {dismissedCards.length > 0 ? (
          <div className="space-y-1.5 pt-2">
            <p className="text-[11px] text-muted-foreground">
              {t(`已暂缓 (${dismissedCards.length})`, `Dismissed (${dismissedCards.length})`)}
            </p>
            {dismissedCards.map(card => (
              <div
                key={card.id}
                className="flex items-center justify-between gap-2 rounded-md border border-dashed bg-muted/20 px-2.5 py-1.5 text-[11px] text-muted-foreground"
              >
                <span className="min-w-0 flex-1 truncate">{card.title}</span>
                <Button
                  className="h-5 gap-1 px-1.5 text-[10px]"
                  size="xs"
                  type="button"
                  variant="ghost"
                  onClick={() => useInpatientCopilotBridgeStore.getState().setSuggestionDismissed(scopeKey, card.id, false)}
                >
                  <RotateCcwIcon aria-hidden="true" className="size-2.5" />
                  <span>{t('复原', 'Restore')}</span>
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {/* 5. Footer In-Place AI Brief Trigger (bedside mode; ward mode places its single trigger in the top radar banner) */}
      {snapshot ? (
        <div className="mt-4 border-t border-border pt-3">
          <Button
            className="w-full gap-1.5 border-info/40 bg-info/10 text-xs text-info hover:bg-info/15"
            data-testid="inpatient-generate-brief-btn"
            disabled={brief?.isRunning === true}
            size="sm"
            type="button"
            variant="outline"
            onClick={triggerInPlaceBrief}
          >
            {brief?.isRunning ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
            ) : (
              <SparklesIcon aria-hidden="true" className="size-3.5" />
            )}
            <span>
              {brief?.isRunning
                ? t('正在生成并归纳简报…', 'Synthesizing brief…')
                : t('让 AI 生成完整查房研判', 'Generate bedside rounding brief')}
            </span>
          </Button>
        </div>
      ) : null}
    </div>
  )
}
