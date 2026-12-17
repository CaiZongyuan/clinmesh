import type { AgentPendingApproval } from '@clinmesh/contracts/agent-sessions'
import type { InpatientWardMonitoringOverview } from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowRightIcon,
  CheckIcon,
  HeartPulseIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react'
import { useMemo } from 'react'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import { ClinicianApprovalCard } from './assistant-turn-components.tsx'
import type { InpatientCopilotSnapshot } from './inpatient-copilot-data.ts'
import {
  deriveInpatientRedlines,
  deriveInpatientSuggestions,
  type InpatientSuggestionCard,
} from './inpatient-suggestions-model.ts'

const EMPTY_FLAG_MAP: Readonly<Record<string, boolean>> = {}

export function InpatientSuggestionsPane({
  approvalPending,
  onAskAi,
  onResolveApproval,
  pendingApprovals,
  snapshot,
  wardOverview,
  zh,
}: {
  approvalPending: boolean
  onAskAi: (prompt: string) => void
  onResolveApproval: (approvalId: string, approved: boolean) => void
  pendingApprovals: readonly AgentPendingApproval[]
  snapshot: InpatientCopilotSnapshot | null
  wardOverview: InpatientWardMonitoringOverview | null
  zh: boolean
}): React.JSX.Element {
  const t = (cnText: string, enText: string) => (zh ? cnText : enText)
  const scopeKey = snapshot?.admissionId ?? '__ward__'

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

  return (
    <div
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
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 font-semibold text-foreground">
              <span>{t('全病区实时查房雷达', 'Ward live rounding radar')}</span>
              {wardOverview ? (
                <Badge className="text-[10px] tabular-nums" variant="info">
                  {t(`在床 ${wardOverview.summary.occupiedBeds} 床`, `${wardOverview.summary.occupiedBeds} occupied`)}
                </Badge>
              ) : null}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t('选择任一床位即可联动床旁安全红线与查房建议，或直接从下方高优事项进入。', 'Select any bed for bedside safety redlines and SBAR suggestions, or jump from priority alerts below.')}
            </p>
          </div>
        )}
      </div>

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
            {t('智能查房与路径建议', 'Rounding & Pathway Suggestions')}
          </h3>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {t(`${activeCards.filter(c => c.status === 'pending').length} 项待处理`, `${activeCards.filter(c => c.status === 'pending').length} pending`)}
          </span>
        </div>

        {activeCards.length === 0 ? (
          <div className="rounded-lg border border-dashed px-3 py-5 text-center text-muted-foreground">
            {t('当前床位无待处理异常建议，可点击下方按钮由 AI 生成完整查房病程。', 'No pending alerts for this bed. Ask AI below for a full rounding summary.')}
          </div>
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
                  <span className="font-semibold leading-snug text-foreground">{card.title}</span>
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

      {/* 5. Footer Full Rounding Prompt Trigger */}
      <div className="mt-4 border-t border-border pt-3">
        <Button
          className="w-full gap-1.5 border-info/40 bg-info/10 text-xs text-info hover:bg-info/15"
          size="sm"
          type="button"
          variant="outline"
          onClick={() => {
            onAskAi(
              snapshot
                ? t(
                    `请针对 ${snapshot.bedName} ${snapshot.patientName}（${snapshot.primaryDiagnosisDisplay ?? '在院患者'}）生成今日完整查房分析：汇总生命体征趋势、MEWS 变化、出入量与异常检验、安全红线及下一步医嘱/手术/出院计划。`,
                    `Generate a full rounding assessment for ${snapshot.bedName} ${snapshot.patientName} summarizing vitals, MEWS, fluid balance, labs, safety redlines, and next actions.`,
                  )
                : t(
                    '请读取当前病区全景监护数据（inpatient.ward-monitoring.read），生成今日全病区查房优先级简报与逐床首要处置建议。',
                    'Read current ward telemetry and generate today’s prioritized ward rounding brief.',
                  ),
            )
          }}
        >
          <SparklesIcon aria-hidden="true" className="size-3.5" />
          <span>{snapshot ? t('让 AI 生成完整查房研判', 'Ask AI for full bedside rounding brief') : t('让 AI 生成全病区查房巡检简报', 'Ask AI for ward rounding brief')}</span>
        </Button>
      </div>
    </div>
  )
}
