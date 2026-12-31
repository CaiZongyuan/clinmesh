import type { InpatientStage } from '@clinmesh/contracts/agent'
import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission, inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import type { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import type {
  InpatientMonitoringBundle,
  InpatientWardMonitoringOverview,
} from '@clinmesh/contracts/inpatient-monitoring'
import type { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQueryClient } from '@tanstack/react-query'
import {
  ArrowRightIcon,
  CheckIcon,
  HeartPulseIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { z } from 'zod'
import { useAssistantRailControls } from '../../shell/advice-slot.tsx'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import { inpatientScopeKey } from '../../shell/inpatient-scope.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { diseasePackKeys } from '../cds/index.ts'
import {
  deriveInpatientRedlines,
  deriveInpatientSuggestions,
  type InpatientCopilotLabSummary,
  type InpatientCopilotSnapshot,
  type InpatientSuggestionCard,
} from './inpatient-suggestions-model.ts'

const EMPTY_FLAG_MAP: Readonly<Record<string, boolean>> = {}

function useQueryCacheValue<T>(queryKey: readonly unknown[] | null): T | undefined {
  const client = useQueryClient()
  const serializedKey = queryKey ? JSON.stringify(queryKey) : null
  return useSyncExternalStore(
    (onStoreChange) => {
      if (!queryKey) return () => undefined
      return client.getQueryCache().subscribe((event) => {
        if (JSON.stringify(event.query.queryKey) === serializedKey) onStoreChange()
      })
    },
    () => (queryKey ? client.getQueryData<T>(queryKey) : undefined),
    () => undefined,
  )
}

function isPotassiumItem(code: string, display: string): boolean {
  const lower = `${code} ${display}`.toLowerCase()
  return (
    code === '2823-3'
    || code === '1400605A'
    || lower.includes('potassium')
    || lower.includes('血钾')
    || lower.includes('血清钾')
    || lower.includes('钾测定')
    || /^钾\b/.test(display.trim())
  )
}

function isCreatinineItem(code: string, display: string): boolean {
  const lower = `${code} ${display}`.toLowerCase()
  return code === '2160-0' || lower.includes('creatinine') || lower.includes('肌酐')
}

function isEgfrItem(code: string, display: string): boolean {
  const lower = `${code} ${display}`.toLowerCase()
  return lower.includes('egfr') || lower.includes('肾小球滤过率')
}

function extractNumericEgfrFromScores(bundle: ClinicalScoreBundle | undefined): number | null {
  if (!bundle) return null
  for (const score of bundle.scores) {
    if (score.status !== 'complete') continue
    if (
      score.id === 'ckd-epi-2021-egfr'
      || score.id.toLowerCase().includes('egfr')
      || score.titleZh.toLowerCase().includes('egfr')
    ) {
      if (typeof score.value === 'number' && Number.isFinite(score.value)) {
        return score.value
      }
    }
  }
  return null
}

export interface InpatientAdviceRailProps {
  readonly admission: InpatientAdmission | undefined
  readonly catalog: z.infer<typeof inpatientCatalogSchema> | undefined
  readonly locale: WorkspaceLocale
  readonly onAskAi?: ((prompt: string, admissionId: string | null) => void) | undefined
  readonly onSelectAdmission: (admissionId: string, stage?: InpatientStage) => void
  readonly session: SessionContext
  readonly wardOverview: InpatientWardMonitoringOverview | null
  readonly write: ReturnType<typeof useInpatientWriteIntent>
}

export function InpatientAdviceRail({
  admission,
  catalog,
  locale,
  onAskAi,
  onSelectAdmission,
  session,
  wardOverview,
  write,
}: InpatientAdviceRailProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cnText: string, enText: string) => (zh ? cnText : enText)
  const railControls = useAssistantRailControls()
  const scope = useMemo(
    () => inpatientScopeKey(session),
    [session.actor.epoch, session.actor.practitionerRoleId, session.actor.workspaceId],
  )
  const admissionId = admission?.id ?? null

  const monitoring = useQueryCacheValue<InpatientMonitoringBundle>(
    admissionId ? [...scope, admissionId, 'monitoring'] : null,
  )
  const clinical = useQueryCacheValue<z.infer<typeof inpatientFullClinicalSchema>>(
    admissionId ? [...scope, admissionId, 'clinical'] : null,
  )
  const investigations = useQueryCacheValue<z.infer<typeof inpatientInvestigationsSchema>>(
    admissionId ? [...scope, admissionId, 'investigations'] : null,
  )
  const surgery = useQueryCacheValue<z.infer<typeof inpatientSurgerySchema>>(
    admissionId ? [...scope, admissionId, 'surgeries'] : null,
  )
  const monitoringScores = useQueryCacheValue<ClinicalScoreBundle>(
    admissionId ? [...scope, admissionId, 'clinical-scores-monitoring'] : null,
  )
  const subjectScoresKey = useMemo(
    () => (
      admissionId
        ? [...diseasePackKeys.subject(scope, { admissionId, kind: 'inpatient' }), 'clinical-scores'] as const
        : null
    ),
    [admissionId, scope],
  )
  const subjectScores = useQueryCacheValue<ClinicalScoreBundle>(subjectScoresKey)

  const snapshot = useMemo<InpatientCopilotSnapshot | null>(() => {
    if (!admission) return null
    const wardBed = wardOverview?.beds.find(bed => bed.admissionId === admission.id)

    const abnormalLabs: InpatientCopilotLabSummary[] = []
    let egfrValue: number | null = extractNumericEgfrFromScores(monitoringScores ?? subjectScores)
    let creatinineUmolL: number | null = null
    let potassiumMmolL: number | null = null

    const sortedLabReqs = [...(investigations?.laboratoryRequests ?? [])]
      .filter(req => req.status !== 'cancelled' && req.report !== undefined)
      .sort((a, b) => Date.parse(a.report?.issuedAt ?? '') - Date.parse(b.report?.issuedAt ?? ''))

    const abnormalByCode = new Map<string, InpatientCopilotLabSummary>()
    for (const req of sortedLabReqs) {
      for (const item of req.report?.results ?? []) {
        const numericValue = typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null
        if (numericValue !== null) {
          if (isEgfrItem(item.code, item.display)) {
            egfrValue = numericValue
          } else if (isCreatinineItem(item.code, item.display)) {
            creatinineUmolL = numericValue
          } else if (isPotassiumItem(item.code, item.display)) {
            potassiumMmolL = numericValue
          }
        }
        if (item.interpretation !== 'normal') {
          const valueText = numericValue !== null
            ? String(Number(numericValue.toFixed(2)))
            : typeof item.value === 'object' && item.value !== null && 'display' in item.value
              ? String(item.value.display)
              : String(item.value)
          abnormalByCode.set(item.code || item.display, {
            code: item.code,
            display: item.display || item.code,
            interpretation: item.interpretation,
            numericValue,
            refText: item.referenceRange?.text ?? '',
            unit: 'unit' in item ? (item.unit?.display ?? '') : '',
            valueText,
          })
        } else {
          abnormalByCode.delete(item.code || item.display)
        }
      }
    }
    abnormalLabs.push(...abnormalByCode.values())

    const primaryDiagnosis = clinical?.diagnosis.entries.find(e => e.role === 'primary') ?? clinical?.diagnosis.entries[0]
    const standbyRequest = surgery?.requests.find(r => r.status === 'standby-pci' && r.adHocPci === undefined)
    const latestEscalation = monitoring?.dailyCareEntries
      .slice()
      .reverse()
      .find(entry => entry.escalateToDoctor || entry.entryKind === 'escalation')
    const latestDoctorRound = monitoring?.dailyCareEntries
      .slice()
      .reverse()
      .find(entry => entry.entryKind === 'doctor-round')
    const hasReconciledDoctorRound = Boolean(
      latestEscalation
      && latestDoctorRound
      && Date.parse(latestDoctorRound.recordedAt) >= Date.parse(latestEscalation.recordedAt)
      && (monitoring?.summary.unacknowledgedEscalationCount ?? 0) === 0,
    )

    const bedCatalogItem = catalog?.beds.find(b => b.id === (admission.bedId ?? admission.lastBedId))
    const wardCatalogItem = catalog?.wards.find(w => w.id === admission.wardId)

    return {
      abnormalLabs: abnormalLabs.slice(0, 8),
      activeOrderDisplays: (clinical?.orders ?? [])
        .filter(o => o.state === 'signed' || o.state === 'verified')
        .map(o => o.display)
        .slice(0, 12),
      admissionId: admission.id,
      admissionStatus: admission.status,
      bedName: bedCatalogItem?.name ?? wardBed?.bedName ?? '—',
      creatinineUmolL,
      egfrValue,
      encounterVersion: monitoring?.encounterVersion ?? admission.versionId,
      hasReconciledDoctorRound,
      hasStandbyPciDecision: standbyRequest !== undefined || (surgery === undefined && wardBed?.hasStandbyPciDecision === true),
      latestEscalationSummary: latestEscalation?.sbarSummary ?? wardBed?.latestCareEntry?.sbarSummary ?? null,
      latestMews: monitoring?.summary.latestMews ?? wardBed?.latestMews ?? null,
      latestVital: monitoring?.summary.latestVital ?? wardBed?.latestVital ?? null,
      patientName: admission.patientName,
      potassiumMmolL,
      primaryDiagnosisDisplay: primaryDiagnosis?.coding.display ?? wardBed?.primaryDiagnosisDisplay ?? admission.referralReason ?? null,
      readOnly: monitoring?.readOnly ?? admission.recordStatus === 'archived',
      standbyPciLabel: standbyRequest?.plannedProcedure.coding.display ?? null,
      todayFluidBalance: monitoring?.summary.todayFluidBalance ?? wardBed?.todayFluidBalance ?? null,
      unacknowledgedEscalationCount: monitoring?.summary.unacknowledgedEscalationCount ?? wardBed?.unacknowledgedEscalationCount ?? 0,
      wardName: wardCatalogItem?.name ?? wardBed?.wardName ?? '',
      watchFlags: monitoring?.summary.watchFlags ?? wardBed?.watchFlags ?? [],
    }
  }, [
    admission,
    catalog?.beds,
    catalog?.wards,
    clinical?.diagnosis.entries,
    clinical?.orders,
    investigations?.laboratoryRequests,
    monitoring?.dailyCareEntries,
    monitoring?.encounterVersion,
    monitoring?.readOnly,
    monitoring?.summary,
    monitoringScores,
    subjectScores,
    surgery,
    wardOverview?.beds,
  ])

  const scopeSignature = `${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId}`
  useEffect(() => {
    useInpatientCopilotBridgeStore.getState().syncScopeSignature(scopeSignature)
  }, [scopeSignature])

  const scopeKey = snapshot?.admissionId ?? '__ward__'
  const adoptedMap = useInpatientCopilotBridgeStore(
    state => state.adoptedIdsByAdmission[scopeKey] ?? EMPTY_FLAG_MAP,
  )
  const dismissedMap = useInpatientCopilotBridgeStore(
    state => state.dismissedIdsByAdmission[scopeKey] ?? EMPTY_FLAG_MAP,
  )

  const redlines = useMemo(() => deriveInpatientRedlines(snapshot, zh), [snapshot, zh])
  const cards = useMemo(
    () => deriveInpatientSuggestions({ adoptedMap, dismissedMap, snapshot, wardOverview, zh }),
    [adoptedMap, dismissedMap, snapshot, wardOverview, zh],
  )
  const activeCards = cards.filter(c => c.status !== 'dismissed')
  const dismissedCards = cards.filter(c => c.status === 'dismissed')
  const pendingCount = redlines.length + activeCards.filter(c => c.status === 'pending').length

  useEffect(() => {
    railControls?.setAdvicePendingCount?.(pendingCount)
  }, [pendingCount, railControls])

  // Explicit clinician confirmation draft for SBAR round write (zero autonomous AI write)
  const [confirmingRound, setConfirmingRound] = useState<{
    readonly admissionId: string
    readonly cardId: string
    readonly encounterVersion: string
    readonly sbarText: string
  } | null>(null)

  useEffect(() => {
    setConfirmingRound(null)
  }, [admissionId])

  const openRoundConfirmation = (card: InpatientSuggestionCard) => {
    if (!snapshot || !card.sbarDraft || snapshot.readOnly) return
    setConfirmingRound({
      admissionId: snapshot.admissionId,
      cardId: card.id,
      encounterVersion: snapshot.encounterVersion,
      sbarText: card.sbarDraft,
    })
  }

  const commitRoundConfirmation = () => {
    if (!confirmingRound || !confirmingRound.sbarText.trim()) return
    useInpatientCopilotBridgeStore.getState().setSuggestionAdopted(
      confirmingRound.admissionId,
      confirmingRound.cardId,
      true,
    )
    write.mutation.mutate({
      operation: 'inpatient.daily-care.record',
      input: {
        admissionId: confirmingRound.admissionId,
        encounterVersion: confirmingRound.encounterVersion,
        entryKind: 'doctor-round',
        escalateToDoctor: false,
        sbarSummary: confirmingRound.sbarText.trim(),
      },
    })
    setConfirmingRound(null)
  }

  const stageActionLabel = (stage: InpatientSuggestionCard['stage']) => {
    if (stage === 'surgery') return t('前往手术决策', 'Open Surgery')
    if (stage === 'orders') return t('前往诊断医嘱', 'Open Orders')
    if (stage === 'investigations') return t('前往检验检查', 'Open Labs')
    if (stage === 'discharge') return t('前往出院评估', 'Open Discharge')
    return t('前往床旁监护', 'Open Monitoring')
  }

  return (
    <div className="flex flex-col gap-3 p-3 text-xs" data-testid="inpatient-advice-rail">
      {/* Header context summary */}
      <div className="rounded-lg border bg-muted/25 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
            <HeartPulseIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
            <span className="truncate">
              {snapshot
                ? `${snapshot.bedName} ${snapshot.patientName}`
                : (wardOverview?.wards[0]?.name ?? t('病区查房建议', 'Ward rounding advice'))}
            </span>
          </div>
          {snapshot?.latestMews ? (
            <Badge
              variant={snapshot.latestMews.riskLevel === 'high' ? 'destructive' : snapshot.latestMews.riskLevel === 'medium' ? 'warning' : 'secondary'}
            >
              MEWS {snapshot.latestMews.total}
            </Badge>
          ) : wardOverview ? (
            <Badge variant="outline">
              {t(`在床 ${wardOverview.summary.occupiedBeds}/${wardOverview.summary.totalBeds}`, `${wardOverview.summary.occupiedBeds}/${wardOverview.summary.totalBeds} occupied`)}
            </Badge>
          ) : null}
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          {snapshot
            ? (snapshot.primaryDiagnosisDisplay ?? t('确定性床旁红线与查房建议（写入操作须医生本人确认）', 'Deterministic bedside redlines & rounding guidance'))
            : t('按高危预警 → 围术期/待回应 → 平稳出院排序，辅助快速查房', 'Beds ranked by risk, pending decisions, and discharge readiness')}
        </p>
      </div>

      {/* 1. Clinical Safety Redlines */}
      {redlines.length > 0 ? (
        <section aria-label={t('临床安全红线', 'Clinical safety redlines')} className="space-y-2" data-testid="inpatient-redlines-section">
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-destructive">
              <ShieldAlertIcon aria-hidden="true" className="size-3.5" />
              <span>{t(`临床安全红线 (${redlines.length})`, `Safety redlines (${redlines.length})`)}</span>
            </h3>
          </div>
          {redlines.map(item => (
            <div
              key={item.id}
              data-testid={`inpatient-redline-${item.id}`}
              className={cn(
                'space-y-1.5 rounded-lg border p-2.5',
                item.severity === 'critical'
                  ? 'border-destructive/50 bg-destructive/5'
                  : 'border-warning/60 bg-warning/10',
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <p className="font-semibold text-foreground">{item.title}</p>
                <Badge variant={item.severity === 'critical' ? 'destructive' : 'warning'}>
                  {item.severity === 'critical' ? t('危急', 'Critical') : t('警戒', 'Watch')}
                </Badge>
              </div>
              <p className="font-mono text-[11px] text-foreground/90">{item.evidence}</p>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{item.guidance}</p>
              {onAskAi ? (
                <div className="flex justify-end pt-0.5">
                  <Button
                    className="h-6 gap-1 border-info/35 bg-info/5 px-2 text-[11px] text-info hover:bg-info/15"
                    size="xs"
                    type="button"
                    variant="outline"
                    onClick={() => onAskAi(item.askPrompt, snapshot?.admissionId ?? null)}
                  >
                    <SparklesIcon aria-hidden="true" className="size-3" />
                    <span>{t('AI 深入分析', 'Ask AI')}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}

      {/* 2. Explicit Human Confirmation Panel for SBAR Round Write */}
      {confirmingRound ? (
        <section
          aria-label={t('确认写入查房回应', 'Confirm doctor round entry')}
          className="space-y-2 rounded-lg border border-info/60 bg-info/5 p-2.5"
          data-testid="inpatient-sbar-confirm-panel"
        >
          <p className="font-semibold text-foreground">
            {t('请核对查房 SBAR 回应内容后确认写入', 'Review SBAR round note before committing')}
          </p>
          <Textarea
            aria-label={t('查房 SBAR 回应内容', 'SBAR round note')}
            className="min-h-20 bg-card text-xs"
            value={confirmingRound.sbarText}
            onChange={event => setConfirmingRound(prev => prev ? { ...prev, sbarText: event.target.value } : null)}
          />
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              size="xs"
              type="button"
              variant="outline"
              onClick={() => setConfirmingRound(null)}
            >
              {t('取消', 'Cancel')}
            </Button>
            <Button
              agentResponsibility
              data-agent-confirm={t('确认写入查房记录', 'Confirm and record doctor round')}
              data-testid="inpatient-sbar-confirm-submit"
              disabled={write.blocked || confirmingRound.sbarText.trim().length === 0}
              size="xs"
              type="button"
              onClick={commitRoundConfirmation}
            >
              <CheckIcon aria-hidden="true" className="size-3" />
              <span>{t('确认写入查房记录', 'Confirm & write round')}</span>
            </Button>
          </div>
        </section>
      ) : null}

      {/* 3. Actionable Bedside / Ward Suggestions */}
      <section aria-label={t('查房与诊疗建议', 'Rounding suggestions')} className="space-y-2" data-testid="inpatient-suggestions-section">
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {snapshot
              ? t(`床旁查房建议 (${activeCards.length})`, `Bedside suggestions (${activeCards.length})`)
              : t(`今日病区查房优先级 (${activeCards.length})`, `Ward rounding queue (${activeCards.length})`)}
          </h3>
        </div>

        {activeCards.length === 0 ? (
          <p className="rounded-md border border-dashed bg-muted/20 px-3 py-3 text-center text-[11px] text-muted-foreground">
            {snapshot
              ? (onAskAi
                  ? t('当前患者无待办预警，可随时在「助手对话」中发起只读查房研判。', 'No open alerts for this patient. Use Assistant chat for on-demand review.')
                  : t('当前患者无待办预警。', 'No open alerts for this patient.'))
              : t('当前病区暂无在床患者，完成入科分床或准备 3 床监护演示病例后将自动排序。', 'No occupied beds yet. Assign a bed or prepare the 3-bed demo to see rounding priorities.')}
          </p>
        ) : (
          activeCards.map((card) => {
            const isReconciled = card.status === 'reconciled'
            const canRunAction = card.actionKind === 'ack-round'
              ? !isReconciled && !snapshot?.readOnly && !write.blocked
              : card.admissionId !== null
            return (
              <div
                key={card.id}
                data-testid={`inpatient-suggestion-${card.id}`}
                className={cn(
                  'space-y-1.5 rounded-lg border bg-card p-2.5',
                  isReconciled
                    ? 'border-success/50 bg-success/5'
                    : card.severity === 'critical'
                      ? 'border-l-[3px] border-l-destructive'
                      : card.severity === 'warning'
                        ? 'border-l-[3px] border-l-warning'
                        : card.severity === 'success'
                          ? 'border-l-[3px] border-l-success'
                          : 'border-l-[3px] border-l-info',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {card.priorityLabel ? (
                      <Badge className="h-4 px-1 font-mono text-[10px]" variant={card.severity === 'critical' ? 'destructive' : card.severity === 'warning' ? 'warning' : 'secondary'}>
                        {card.priorityLabel}
                      </Badge>
                    ) : null}
                    <p className="font-semibold text-foreground">{card.title}</p>
                  </div>
                  {isReconciled ? (
                    <Badge variant="success">{t('已核实生效', 'Reconciled')}</Badge>
                  ) : null}
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">{card.rationale}</p>
                <p className="font-mono text-[11px] text-foreground/80">{card.evidence}</p>

                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {canRunAction ? (
                      <Button
                        className="h-6 gap-1 px-2 text-[11px]"
                        data-testid={card.actionKind === 'ack-round' ? 'inpatient-sbar-open-confirm-btn' : undefined}
                        size="xs"
                        type="button"
                        variant="outline"
                        onClick={() => {
                          if (card.actionKind === 'ack-round') {
                            openRoundConfirmation(card)
                          } else if (card.admissionId) {
                            onSelectAdmission(card.admissionId, card.stage)
                          }
                        }}
                      >
                        {card.actionKind === 'ack-round' ? (
                          <>
                            <CheckIcon aria-hidden="true" className="size-3" />
                            <span>{t('核对并写入查房回应', 'Review & record round')}</span>
                          </>
                        ) : (
                          <>
                            <span>{stageActionLabel(card.stage)}</span>
                            <ArrowRightIcon aria-hidden="true" className="size-3" />
                          </>
                        )}
                      </Button>
                    ) : null}

                    {onAskAi ? (
                      <Button
                        className="h-6 gap-1 border-info/35 bg-info/5 px-2 text-[11px] text-info hover:bg-info/15"
                        size="xs"
                        type="button"
                        variant="outline"
                        onClick={() => onAskAi(card.askPrompt, card.admissionId ?? snapshot?.admissionId ?? null)}
                      >
                        <SparklesIcon aria-hidden="true" className="size-3" />
                        <span>{t('AI 深入分析', 'Ask AI')}</span>
                      </Button>
                    ) : null}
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
    </div>
  )
}
