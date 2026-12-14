import type {
  AmbientClinicalDocumentFieldKey,
  AmbientFieldProvenance,
  AmbientSuggestedAction,
  ClinicalSuggestionDomain,
  ClinicalSuggestionInvestigationSubKind,
  ClinicalSuggestionItem,
} from '@clinmesh/contracts/agent-sessions'
import type { ClinicalPromptCard } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { toast } from '@clinmesh/ui/components/toast'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowRightIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  RotateCcwIcon,
  SparklesIcon,
  StethoscopeIcon,
  Undo2Icon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  reconcileSuggestionVisualState,
  useClinicalSuggestionsBridgeStore,
  type ReconciledSuggestionView,
} from '../../shell/clinical-suggestions-bridge.ts'
import {
  doctorCaseDetailQueryKey,
  useCachedQueryData,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import { useClinicalPrompts } from '../cds/index.ts'
import { AmbientSuggestionChips } from './ambient-suggestion-chips.tsx'
import type { AssistantSpecialtyContextData } from './assistant-specialty-dock.tsx'

const FIELD_LABELS_ZH: Readonly<Record<AmbientClinicalDocumentFieldKey, string>> = {
  chiefComplaint: '主诉',
  historyOfPresentIllness: '现病史',
  priorMedicalHistory: '既往史',
  menstrualHistory: '月经史',
  obstetricHistory: '孕产史',
  familyHistory: '家族史',
  allergyHistory: '过敏史',
  physicalExamination: '体格检查',
  auxiliaryExamination: '辅助检查',
  assessment: '评估',
  disposition: '处置',
  followUp: '随访',
}

const EMPTY_HUMAN_EDITED_FIELDS: readonly AmbientClinicalDocumentFieldKey[] = []

const DOMAIN_ORDER: readonly ClinicalSuggestionDomain[] = [
  'record',
  'diagnosis',
  'investigation',
  'prescription',
]

function domainLabel(domain: ClinicalSuggestionDomain, zh: boolean): string {
  switch (domain) {
    case 'record':
      return zh ? '病历录入' : 'Medical Record'
    case 'diagnosis':
      return zh ? '诊断' : 'Diagnosis'
    case 'investigation':
      return zh ? '检验检查' : 'Investigations'
    case 'prescription':
      return zh ? '处方' : 'Prescription'
  }
}

function subKindLabel(subKind: ClinicalSuggestionInvestigationSubKind, zh: boolean): string {
  switch (subKind) {
    case 'laboratory':
      return zh ? '检验' : 'Lab'
    case 'imaging':
      return zh ? '放射检查' : 'Imaging'
    case 'pathology':
      return zh ? '病理会诊' : 'Pathology'
    case 'examination':
      return zh ? '功能检查' : 'Exam'
  }
}

function verificationLabel(status: string, zh: boolean): string {
  switch (status) {
    case 'confirmed':
      return zh ? '确诊' : 'Confirmed'
    case 'provisional':
      return zh ? '初步诊断' : 'Provisional'
    case 'unconfirmed':
      return zh ? '疑似/待查' : 'Unconfirmed'
    case 'refuted':
      return zh ? '已排除' : 'Refuted'
    default:
      return status
  }
}

function logicalSuggestionKey(item: ClinicalSuggestionItem): string {
  switch (item.domain) {
    case 'record':
      return `record:${item.field}`
    case 'diagnosis':
      return `diagnosis:${item.catalogItemId}`
    case 'investigation':
      return `investigation:${item.subKind}:${item.catalogItemId}`
    case 'prescription':
      return `prescription:${item.catalogItemId}`
  }
}

function formatPriceFen(priceFen: number | undefined): string | undefined {
  if (typeof priceFen !== 'number' || !Number.isFinite(priceFen) || priceFen < 0) return undefined
  return `¥ ${(priceFen / 100).toFixed(2)}`
}

/** Projects deterministic CDS rule-out laboratory items into unified suggestion cards (0 LLM calls). */
function projectCdsPromptSuggestions(
  cards: readonly ClinicalPromptCard[] | undefined,
  zh: boolean,
): ClinicalSuggestionItem[] {
  if (!cards || cards.length === 0) return []
  const items: ClinicalSuggestionItem[] = []
  const nowIso = new Date().toISOString()

  for (const card of cards) {
    if (card.dismissal !== null) continue
    if (card.category === 'rule-out-checklist') {
      for (const ruleItem of card.ruleOutItems) {
        if (ruleItem.dismissal !== null || ruleItem.status !== 'not-ordered') continue
        if (ruleItem.catalogItemKind !== 'laboratory' || !ruleItem.catalogItemId) continue
        const allowed = ruleItem.allowedIndicationCodes ?? []
        const indicationCode = allowed.length === 0 || allowed.includes('clinical-evaluation')
          ? 'clinical-evaluation'
          : allowed[0]!
        const priceText = formatPriceFen(ruleItem.reviewedService?.outpatientBilling?.priceFen)
        items.push({
          id: `cds:${card.cardId}#${ruleItem.id}`,
          domain: 'investigation',
          subKind: 'laboratory',
          source: 'cds',
          sourceLabel: zh ? '专病规则' : 'CDS Rule',
          title: ruleItem.labelZh,
          status: 'pending',
          catalogItemId: ruleItem.catalogItemId,
          display: ruleItem.labelZh,
          indicationCode,
          ...(ruleItem.purposeZh ? { indication: ruleItem.purposeZh } : {}),
          ...(priceText !== undefined ? { priceText } : {}),
          ...(ruleItem.reviewedService !== null && ruleItem.reviewedService !== undefined
            ? { reviewedService: ruleItem.reviewedService }
            : {}),
          actionable: ruleItem.reviewedService !== null && ruleItem.reviewedService !== undefined,
          ...(ruleItem.reviewedService === null || ruleItem.reviewedService === undefined
            ? { unavailableReason: ruleItem.catalogUnavailableReasonZh ?? (zh ? '当前医院目录暂无对应可开立项目' : 'Not orderable in current catalog') }
            : {}),
          rationale: ruleItem.purposeZh ?? card.summary,
          ...(ruleItem.noteZh ? { evidence: ruleItem.noteZh } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        })
      }
    }
  }
  return items
}

/** Projects auto-applied ambient EMR field provenance entries into unified record suggestion cards. */
function projectAmbientProvenanceSuggestions(
  fieldProvenance: Readonly<Record<string, AmbientFieldProvenance>>,
  zh: boolean,
): ClinicalSuggestionItem[] {
  const items: ClinicalSuggestionItem[] = []
  for (const entry of Object.values(fieldProvenance)) {
    if (entry.status === 'reverted') continue
    if (entry.appliedValue.trim().length === 0) continue
    const labelZh = FIELD_LABELS_ZH[entry.field] ?? entry.field
    items.push({
      id: `ambient-prov:${entry.field}`,
      domain: 'record',
      source: 'ambient',
      sourceLabel: zh ? `随问诊 · 第${entry.roundNumber}轮` : `Ambient · R${entry.roundNumber}`,
      title: zh ? `补充「${labelZh}」` : `Draft ${labelZh}`,
      status: 'accepted',
      autoApplied: true,
      field: entry.field,
      proposedValue: entry.appliedValue,
      previousValue: entry.previousValue,
      mode: 'replace',
      evidence: zh ? `来自第 ${entry.roundNumber} 轮医患问诊自动提取（保护手改）` : `Auto-drafted from consultation round ${entry.roundNumber}`,
      sourceTurnId: entry.sourceTurnId,
      roundNumber: entry.roundNumber,
      createdAt: entry.updatedAt,
      updatedAt: entry.updatedAt,
    })
  }
  return items
}

export interface UnifiedSuggestionRow {
  readonly item: ClinicalSuggestionItem
  readonly reconciled: ReconciledSuggestionView
}

/**
 * Shared hook merging server AI proposals, hybrid ambient EMR provenance, and deterministic CDS
 * rule-out suggestions, reconciled live against TanStack Query `doctor-case` + local center drafts.
 */
export function useUnifiedClinicalSuggestions(input: {
  readonly activeCaseId: string | null
  readonly session: SessionContext
  readonly serverSuggestions: readonly ClinicalSuggestionItem[]
  readonly ambientFieldProvenance: Readonly<Record<string, AmbientFieldProvenance>>
  readonly specialtyContext: AssistantSpecialtyContextData
  readonly zh: boolean
}): {
  readonly rows: readonly UnifiedSuggestionRow[]
  readonly pendingCount: number
  readonly serverPendingCount: number
} {
  const { activeCaseId, session, serverSuggestions, ambientFieldProvenance, specialtyContext, zh } = input
  const promptsQuery = useClinicalPrompts(
    specialtyContext.target,
    specialtyContext.scope,
    { timing: 'encounter-open' },
    { enabled: specialtyContext.enabled },
  )

  const caseDetail = useCachedQueryData<DoctorCaseDetail>(
    activeCaseId !== null ? doctorCaseDetailQueryKey(session.actor, activeCaseId) : null,
    { prefix: true },
  )
  const centerDraft = useClinicalSuggestionsBridgeStore(
    state => (activeCaseId !== null ? state.centerDraftByCaseId[activeCaseId] : undefined),
  )
  const undoSnapshots = useClinicalSuggestionsBridgeStore(
    state => (activeCaseId !== null ? state.undoSnapshotsByCaseId[activeCaseId] : undefined),
  )
  const optimisticStatuses = useClinicalSuggestionsBridgeStore(
    state => (activeCaseId !== null ? state.optimisticStatusByCaseId[activeCaseId] : undefined),
  )
  const humanEditedFields = useConsultationAmbientStore(
    state => (activeCaseId !== null
      ? (state.humanEditedFieldsByCaseId[activeCaseId] ?? EMPTY_HUMAN_EDITED_FIELDS)
      : EMPTY_HUMAN_EDITED_FIELDS),
  )

  const mergedItems = useMemo(() => {
    const byKey = new Map<string, ClinicalSuggestionItem>()
    const ordered: ClinicalSuggestionItem[] = []

    const pushUnique = (item: ClinicalSuggestionItem) => {
      const key = logicalSuggestionKey(item)
      if (byKey.has(key)) return
      byKey.set(key, item)
      ordered.push(item)
    }

    for (const item of serverSuggestions) {
      pushUnique(item)
    }
    for (const item of projectAmbientProvenanceSuggestions(ambientFieldProvenance, zh)) {
      pushUnique(item)
    }
    for (const item of projectCdsPromptSuggestions(promptsQuery.data?.cards, zh)) {
      pushUnique(item)
    }
    return ordered
  }, [ambientFieldProvenance, promptsQuery.data?.cards, serverSuggestions, zh])

  return useMemo(() => {
    const rows: UnifiedSuggestionRow[] = mergedItems.map((item) => ({
      item,
      reconciled: reconcileSuggestionVisualState({
        suggestion: item,
        caseDetail,
        centerDraft,
        undoSnapshot: undoSnapshots?.[item.id],
        optimisticStatus: optimisticStatuses?.[item.id],
        humanEditedFields,
      }),
    }))
    const pendingCount = rows.filter(r => r.reconciled.status === 'pending').length
    const serverPendingCount = rows.filter(
      r => r.item.source !== 'cds' && r.reconciled.status === 'pending',
    ).length
    return { rows, pendingCount, serverPendingCount }
  }, [caseDetail, centerDraft, humanEditedFields, mergedItems, optimisticStatuses, undoSnapshots])
}

function isSafeToBatchAccept(row: UnifiedSuggestionRow): boolean {
  if (row.reconciled.status !== 'pending') return false
  if (row.item.safetyBlocker !== undefined) return false
  if (row.reconciled.humanEditConflict) return false
  if (row.reconciled.trackConflictReason !== undefined) return false
  if (row.item.domain === 'investigation' && row.item.actionable === false) return false
  return true
}

export interface ClinicalSuggestionsPaneProps {
  readonly activeCaseId: string | null
  readonly rows: readonly UnifiedSuggestionRow[]
  readonly ambientSuggestedActions: readonly AmbientSuggestedAction[]
  readonly specialtyContext: AssistantSpecialtyContextData
  readonly isRunning: boolean
  readonly zh: boolean
  readonly onOpenGuidelineDrawer: () => void
  readonly onAskAssistantForSuggestions: () => void
  readonly onAmbientAction: (action: AmbientSuggestedAction) => void
  readonly onServerResolve: (suggestionId: string, action: 'accept' | 'undo' | 'dismiss' | 'restore') => void
  readonly onRevertAmbientField: (field: AmbientClinicalDocumentFieldKey, previousValue: string, updatedAt?: string) => void
}

export function ClinicalSuggestionsPane({
  activeCaseId,
  rows,
  ambientSuggestedActions,
  specialtyContext,
  isRunning,
  zh,
  onOpenGuidelineDrawer,
  onAskAssistantForSuggestions,
  onAmbientAction,
  onServerResolve,
  onRevertAmbientField,
}: ClinicalSuggestionsPaneProps): React.JSX.Element {
  const [filter, setFilter] = useState<'all' | ClinicalSuggestionDomain>('all')
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({})
  const [showSettled, setShowSettled] = useState(false)
  const [conflictModal, setConflictModal] = useState<{
    suggestion: Extract<ClinicalSuggestionItem, { domain: 'record' }>
    currentValue: string
  } | null>(null)
  const [blockerModal, setBlockerModal] = useState<ClinicalSuggestionItem | null>(null)
  const [undoConfirmModal, setUndoConfirmModal] = useState<ClinicalSuggestionItem | null>(null)

  const centerDraft = useClinicalSuggestionsBridgeStore(
    state => (activeCaseId !== null ? state.centerDraftByCaseId[activeCaseId] : undefined),
  )

  const filteredRows = useMemo(
    () => rows.filter(r => filter === 'all' || r.item.domain === filter),
    [filter, rows],
  )
  const activeRows = useMemo(
    () => filteredRows.filter(
      r => r.reconciled.status === 'pending'
        || r.reconciled.status === 'accepted'
        || r.reconciled.status === 'modified',
    ),
    [filteredRows],
  )
  const settledRows = useMemo(
    () => filteredRows.filter(
      r => r.reconciled.status === 'committed' || r.reconciled.status === 'dismissed',
    ),
    [filteredRows],
  )

  const safeBatchCandidates = useMemo(
    () => activeRows.filter(isSafeToBatchAccept),
    [activeRows],
  )

  const isAmbientProvId = (id: string) => id.startsWith('ambient-prov:')
  const isCdsId = (id: string) => id.startsWith('cds:')

  const handleAccept = (
    row: UnifiedSuggestionRow,
    options?: { conflictResolution?: 'append' | 'replace'; silentToast?: boolean },
  ) => {
    if (activeCaseId === null) return
    const { item, reconciled } = row

    if (item.safetyBlocker !== undefined) {
      setBlockerModal(item)
      return
    }
    if (reconciled.trackConflictReason !== undefined) {
      toast.add({
        type: 'warning',
        title: zh ? '处方轨道冲突' : 'Prescription track conflict',
        description: reconciled.trackConflictReason,
      })
      return
    }
    if (item.domain === 'investigation' && item.actionable === false) {
      toast.add({
        type: 'warning',
        title: zh ? '目录暂不可直接开立' : 'Not orderable directly',
        description: item.unavailableReason ?? (zh ? '请核对医院目录后手动选择。' : 'Select manually from catalog.'),
      })
      return
    }
    if (item.domain === 'record' && reconciled.humanEditConflict && options?.conflictResolution === undefined) {
      const currentValue = centerDraft?.emrFields?.[item.field] ?? ''
      setConflictModal({ suggestion: item, currentValue })
      return
    }

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.setOptimisticStatus(activeCaseId, item.id, 'accepted')
    bridge.requestApplySuggestion(activeCaseId, item, options)
    if (!isAmbientProvId(item.id) && !isCdsId(item.id)) {
      onServerResolve(item.id, 'accept')
    }

    if (!options?.silentToast) {
      toast.add({
        type: 'success',
        title: zh ? `已采纳「${item.title}」进入中间草稿区` : `Accepted "${item.title}" into draft`,
        action: {
          label: zh ? '撤销' : 'Undo',
          onAction: () => handleUndo(row, true),
        },
      })
    }
  }

  const handleUndo = (row: UnifiedSuggestionRow, force = false) => {
    if (activeCaseId === null) return
    const { item, reconciled } = row

    if (reconciled.status === 'modified' && !force) {
      setUndoConfirmModal(item)
      return
    }

    if (isAmbientProvId(item.id) && item.domain === 'record') {
      onRevertAmbientField(item.field, item.previousValue ?? '', item.updatedAt)
      return
    }

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.setOptimisticStatus(activeCaseId, item.id, 'pending')
    bridge.requestUndoSuggestion(activeCaseId, item, { force })
    if (!isCdsId(item.id)) {
      onServerResolve(item.id, 'undo')
    }
    toast.add({
      type: 'info',
      title: zh ? `已撤销「${item.title}」` : `Reverted "${item.title}"`,
    })
  }

  const handleDismiss = (row: UnifiedSuggestionRow) => {
    if (activeCaseId === null) return
    const { item } = row
    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.setOptimisticStatus(activeCaseId, item.id, 'dismissed')
    if (!isAmbientProvId(item.id) && !isCdsId(item.id)) {
      onServerResolve(item.id, 'dismiss')
    }
    toast.add({
      type: 'info',
      title: zh ? `已忽略建议「${item.title}」` : `Dismissed "${item.title}"`,
      action: {
        label: zh ? '恢复' : 'Restore',
        onAction: () => handleRestore(row),
      },
    })
  }

  const handleRestore = (row: UnifiedSuggestionRow) => {
    if (activeCaseId === null) return
    const { item } = row
    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.setOptimisticStatus(activeCaseId, item.id, 'pending')
    if (!isAmbientProvId(item.id) && !isCdsId(item.id)) {
      onServerResolve(item.id, 'restore')
    }
  }

  const handleLocate = (item: ClinicalSuggestionItem) => {
    if (activeCaseId === null) return
    useClinicalSuggestionsBridgeStore.getState().requestLocateSuggestion(activeCaseId, {
      domain: item.domain,
      ...(item.domain === 'investigation' ? { subKind: item.subKind, targetId: item.catalogItemId } : {}),
      ...(item.domain === 'record' ? { field: item.field, targetId: item.field } : {}),
      ...(item.domain === 'diagnosis' ? { targetId: item.catalogItemId } : {}),
      ...(item.domain === 'prescription' ? { targetId: item.catalogItemId } : {}),
    })
  }

  const handleBatchAccept = (targets: readonly UnifiedSuggestionRow[]) => {
    if (activeCaseId === null || targets.length === 0) return
    for (const row of targets) {
      handleAccept(row, { silentToast: true })
    }
    toast.add({
      type: 'success',
      title: zh
        ? `已一键采纳 ${targets.length} 条安全建议进入中间草稿区`
        : `Accepted ${targets.length} safe suggestions into draft`,
      action: {
        label: zh ? '全部撤销' : 'Undo all',
        onAction: () => {
          for (const row of targets) {
            handleUndo(row, true)
          }
        },
      },
    })
  }

  const renderCard = (row: UnifiedSuggestionRow) => {
    const { item, reconciled } = row
    const status = reconciled.status
    const isExpanded = Boolean(expandedEvidence[item.id])
    const hasEvidence = Boolean(item.rationale || item.evidence || item.guidelineRef)

    const statusBadge = (() => {
      if (status === 'pending') {
        if (item.safetyBlocker !== undefined) {
          return <Badge variant="destructive">{zh ? '安全拦截' : 'Blocked'}</Badge>
        }
        return <Badge variant="info">{zh ? '待采纳' : 'Pending'}</Badge>
      }
      if (status === 'accepted') {
        return (
          <Badge variant="success">
            {item.autoApplied ? (zh ? '已自动写入草稿' : 'Auto-drafted') : (zh ? '已采纳 · 草稿中' : 'In draft')}
          </Badge>
        )
      }
      if (status === 'modified') {
        return <Badge variant="warning">{zh ? '已采纳（已手改）' : 'Edited'}</Badge>
      }
      if (status === 'committed') {
        return <Badge variant="success">{zh ? '已正式生效 ✓' : 'Committed ✓'}</Badge>
      }
      return <Badge variant="secondary">{zh ? '已忽略' : 'Dismissed'}</Badge>
    })()

    const cardAccentClass = status === 'pending'
      ? (item.safetyBlocker !== undefined ? 'border-l-[3px] border-l-destructive' : 'border-l-[3px] border-l-info')
      : status === 'accepted'
        ? 'border-l-[3px] border-l-success bg-success/5'
        : status === 'modified'
          ? 'border-l-[3px] border-l-warning bg-warning/5'
          : 'bg-muted/40 opacity-80'

    return (
      <article
        className={cn(
          'flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5 text-xs transition-colors',
          cardAccentClass,
        )}
        data-suggestion-domain={item.domain}
        data-suggestion-status={status}
        data-testid={`clinical-suggestion-card-${item.id}`}
        key={item.id}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 font-semibold leading-snug text-foreground">
            {item.title}
          </div>
          <div className="shrink-0">{statusBadge}</div>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <Badge className="px-1.5 py-0 text-[10.5px]" variant="secondary">
            {item.domain === 'investigation' ? subKindLabel(item.subKind, zh) : domainLabel(item.domain, zh)}
          </Badge>
          <Badge
            className="px-1.5 py-0 text-[10.5px]"
            variant={item.source === 'cds' ? 'warning' : 'outline'}
          >
            {item.sourceLabel}
          </Badge>
        </div>

        {/* Structured preview */}
        <div className="rounded-md border border-border/80 bg-muted/40 px-2 py-1.5 text-[12px] leading-relaxed text-foreground/90">
          {item.domain === 'record' ? (
            <div className="line-clamp-4 whitespace-pre-wrap">{item.proposedValue}</div>
          ) : item.domain === 'diagnosis' ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {item.code ? <span className="font-mono text-[11px] text-muted-foreground">{item.code}</span> : null}
              <span className="font-medium">
                {item.role === 'primary' ? (zh ? '建议为主诊断' : 'Primary') : (zh ? '建议为次诊断' : 'Secondary')}
              </span>
              <span className="text-muted-foreground">· {verificationLabel(item.verificationStatus, zh)}</span>
            </div>
          ) : item.domain === 'investigation' ? (
            <div className="space-y-0.5">
              {item.indication || item.purpose ? (
                <div>{zh ? '指征：' : 'Indication: '}{item.indication ?? item.purpose}</div>
              ) : null}
              {item.priceText ? (
                <div className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {zh ? '参考费用：' : 'Price: '}{item.priceText}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="tabular-nums">
              <span>{item.doseText} · {item.frequencyCode} · {item.routeCode} · {item.courseDays}{zh ? '天' : 'd'} · {item.quantity}</span>
              <span className="ml-1 text-muted-foreground">
                ({item.sourceTrack === 'reference' ? (zh ? '国家参考目录' : 'Reference') : (zh ? '本院药房' : 'Hospital')})
              </span>
            </div>
          )}
        </div>

        {/* Safety blockers & conflict alerts */}
        {item.safetyBlocker !== undefined ? (
          <div className="flex items-start gap-1.5 rounded-md border border-destructive/35 bg-destructive/10 px-2 py-1.5 text-[11.5px] text-destructive">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{item.safetyBlocker}</span>
          </div>
        ) : reconciled.humanEditConflict ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-[11.5px] text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {zh
                ? '中间病历该字段您已有手改，点击「采纳」可选择追加或覆盖（绝不静默覆盖）。'
                : 'Manual edit detected in this EMR field; accept lets you choose append or replace.'}
            </span>
          </div>
        ) : reconciled.trackConflictReason !== undefined ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-[11.5px] text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{reconciled.trackConflictReason}</span>
          </div>
        ) : item.domain === 'investigation' && item.actionable === false && item.unavailableReason ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-[11.5px] text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{item.unavailableReason}</span>
          </div>
        ) : item.safetyWarning !== undefined ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-[11.5px] text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{item.safetyWarning}</span>
          </div>
        ) : null}

        {/* Collapsible evidence */}
        {isExpanded && hasEvidence ? (
          <div className="space-y-1 rounded-r-md border-l-2 border-info/50 bg-muted/30 px-2 py-1.5 text-[11.5px] text-muted-foreground">
            {item.rationale ? <div><strong className="text-foreground">{zh ? '推荐理由：' : 'Rationale: '}</strong>{item.rationale}</div> : null}
            {item.evidence ? <div><strong className="text-foreground">{zh ? '病例依据：' : 'Evidence: '}</strong>{item.evidence}</div> : null}
            {item.guidelineRef ? <div><strong className="text-foreground">{zh ? '指南参考：' : 'Guideline: '}</strong>{item.guidelineRef}</div> : null}
          </div>
        ) : null}

        {/* Action footer */}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center gap-1">
            {hasEvidence ? (
              <Button
                className="h-6 px-1.5 text-[11px] text-muted-foreground"
                onClick={() => setExpandedEvidence(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
                size="xs"
                type="button"
                variant="ghost"
              >
                <BookOpenIcon aria-hidden="true" className="size-3" />
                {isExpanded ? (zh ? '收起依据' : 'Hide') : (zh ? '依据' : 'Why')}
              </Button>
            ) : null}
            {status === 'pending' ? (
              <Button
                className="h-6 px-1.5 text-[11px] text-muted-foreground"
                onClick={() => handleLocate(item)}
                size="xs"
                type="button"
                variant="ghost"
              >
                {zh ? '定位中间区' : 'Locate'}
              </Button>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            {status === 'pending' ? (
              <>
                <Button
                  className="h-6 px-2 text-[11.5px]"
                  data-testid={`suggestion-dismiss-${item.id}`}
                  onClick={() => handleDismiss(row)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '忽略' : 'Dismiss'}
                </Button>
                <Button
                  className="h-6 gap-1 px-2 text-[11.5px]"
                  data-testid={`suggestion-accept-${item.id}`}
                  onClick={() => handleAccept(row)}
                  size="xs"
                  type="button"
                  variant={item.safetyBlocker !== undefined ? 'outline' : 'default'}
                >
                  <CheckIcon aria-hidden="true" className="size-3" />
                  {item.safetyBlocker !== undefined ? (zh ? '查看拦截' : 'Review') : (zh ? '采纳' : 'Accept')}
                </Button>
              </>
            ) : status === 'accepted' || status === 'modified' ? (
              <>
                <Button
                  className="h-6 gap-1 px-2 text-[11.5px]"
                  data-testid={`suggestion-undo-${item.id}`}
                  onClick={() => handleUndo(row)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <Undo2Icon aria-hidden="true" className="size-3" />
                  {zh ? '撤销' : 'Undo'}
                </Button>
                <Button
                  className="h-6 gap-1 border-info/40 bg-info/10 px-2 text-[11.5px] text-info hover:bg-info/15 hover:text-info"
                  onClick={() => handleLocate(item)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {zh ? '去核对' : 'Inspect'}
                  <ArrowRightIcon aria-hidden="true" className="size-3" />
                </Button>
              </>
            ) : status === 'committed' ? (
              <Button
                className="h-6 gap-1 px-2 text-[11.5px] text-muted-foreground"
                onClick={() => handleLocate(item)}
                size="xs"
                type="button"
                variant="ghost"
              >
                {zh ? '查看正式记录' : 'View record'}
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </Button>
            ) : (
              <Button
                className="h-6 gap-1 px-2 text-[11.5px]"
                data-testid={`suggestion-restore-${item.id}`}
                onClick={() => handleRestore(row)}
                size="xs"
                type="button"
                variant="outline"
              >
                <RotateCcwIcon aria-hidden="true" className="size-3" />
                {zh ? '恢复建议' : 'Restore'}
              </Button>
            )}
          </div>
        </div>
      </article>
    )
  }

  const filterChips: ReadonlyArray<{ key: 'all' | ClinicalSuggestionDomain; label: string }> = [
    { key: 'all', label: zh ? '全部' : 'All' },
    { key: 'record', label: zh ? '病历' : 'EMR' },
    { key: 'diagnosis', label: zh ? '诊断' : 'Dx' },
    { key: 'investigation', label: zh ? '检验检查' : 'Orders' },
    { key: 'prescription', label: zh ? '处方' : 'Rx' },
  ]

  const primaryPack = specialtyContext.summary.activePills[0]

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="clinical-suggestions-pane">
      {/* Filter chips + batch safe accept toolbar */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-border bg-card px-3 py-2">
        <div aria-label={zh ? '按临床域筛选智能建议' : 'Filter suggestions by clinical domain'} className="flex flex-wrap gap-1" role="group">
          {filterChips.map((chip) => {
            const count = rows.filter(
              r => r.reconciled.status === 'pending' && (chip.key === 'all' || r.item.domain === chip.key),
            ).length
            const active = filter === chip.key
            return (
              <Button
                aria-pressed={active}
                className={cn(
                  'h-6 gap-1 rounded-full px-2.5 text-[11.5px]',
                  active
                    ? 'border-info/50 bg-info/10 text-info hover:bg-info/15 hover:text-info'
                    : 'text-muted-foreground',
                )}
                data-testid={`suggestions-filter-${chip.key}`}
                key={chip.key}
                onClick={() => setFilter(chip.key)}
                size="xs"
                type="button"
                variant="outline"
              >
                <span>{chip.label}</span>
                {count > 0 ? <span className="font-semibold tabular-nums">{count}</span> : null}
              </Button>
            )
          })}
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[11.5px] text-muted-foreground">
            {zh ? '采纳仅入草稿 · 随时可一键撤销' : 'Accept stages to draft · reversible anytime'}
          </span>
          <Button
            className="h-6 shrink-0 gap-1 border-info/40 bg-info/10 px-2 text-[11.5px] text-info hover:bg-info/15 hover:text-info"
            data-testid="suggestions-batch-accept-btn"
            disabled={safeBatchCandidates.length === 0 || activeCaseId === null}
            onClick={() => handleBatchAccept(safeBatchCandidates)}
            size="xs"
            type="button"
            variant="outline"
          >
            <CheckIcon aria-hidden="true" className="size-3" />
            {zh ? `一键采纳安全项 (${safeBatchCandidates.length})` : `Accept safe (${safeBatchCandidates.length})`}
          </Button>
        </div>
      </div>

      {/* Compact specialty status & guideline shortcut */}
      {specialtyContext.enabled ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-[11.5px]">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <StethoscopeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            {primaryPack !== undefined ? (
              <Badge className="max-w-full truncate text-[10.5px]" variant={primaryPack.phase === 'active' ? 'success' : 'warning'}>
                {zh ? primaryPack.titleZh : primaryPack.titleEn}
              </Badge>
            ) : (
              <span className="truncate text-muted-foreground">
                {zh ? '常规门诊诊疗路径' : 'General outpatient pathway'}
              </span>
            )}
          </div>
          {(specialtyContext.guidelineTopics.data?.items.length ?? 0) > 0 ? (
            <Button
              className="h-6 shrink-0 gap-1 px-1.5 text-[11px]"
              onClick={onOpenGuidelineDrawer}
              size="xs"
              type="button"
              variant="ghost"
            >
              <BookOpenIcon aria-hidden="true" className="size-3" />
              {zh ? '指南原文' : 'Guidelines'}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Main Suggestions Stream */}
      <div className="cm-assistant-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
        {activeCaseId === null ? (
          <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            {zh ? '请先在左侧选择一位接诊中患者，智能建议将自动绑定当前病例。' : 'Select an active patient to view clinical suggestions.'}
          </div>
        ) : activeRows.length === 0 ? (
          <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-border bg-muted/20 p-4 text-xs">
            <div className="flex items-center gap-2 font-semibold text-foreground">
              <SparklesIcon aria-hidden="true" className="size-4 text-info" />
              <span>{zh ? '暂无待处理的结构化建议' : 'No pending clinical suggestions'}</span>
            </div>
            <p className="leading-relaxed text-muted-foreground">
              {zh
                ? '可一键让临床助手综合当前问诊、体征、既往史与检验结果，生成涵盖「病历录入、诊断、检验检查与处方」的结构化建议卡片，点击即可采纳入草稿或一键撤销。'
                : 'Ask the clinician assistant to generate structured EMR, diagnosis, investigation, and prescription cards you can accept or undo in one click.'}
            </p>
            <Button
              className="gap-1.5"
              data-testid="suggestions-generate-cta"
              disabled={isRunning}
              onClick={onAskAssistantForSuggestions}
              size="sm"
              type="button"
              variant="outline"
            >
              <SparklesIcon aria-hidden="true" className="size-3.5 text-info" />
              {isRunning
                ? (zh ? '助手正在分析病例…' : 'Analyzing case…')
                : (zh ? '立即分析病例并生成智能建议' : 'Generate clinical suggestions')}
            </Button>
          </div>
        ) : filter === 'all' ? (
          DOMAIN_ORDER.map((domain) => {
            const group = activeRows.filter(r => r.item.domain === domain)
            if (group.length === 0) return null
            const groupSafe = group.filter(isSafeToBatchAccept)
            return (
              <section className="flex flex-col gap-2" key={domain}>
                <div className="flex items-center justify-between gap-2 px-0.5 text-[11.5px] font-semibold text-muted-foreground">
                  <span>{domainLabel(domain, zh)}（{group.length}）</span>
                  {groupSafe.length > 1 ? (
                    <Button
                      className="h-5 px-1.5 text-[11px]"
                      onClick={() => handleBatchAccept(groupSafe)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {zh ? `采纳本组 (${groupSafe.length})` : `Accept group (${groupSafe.length})`}
                    </Button>
                  ) : null}
                </div>
                {group.map(renderCard)}
              </section>
            )
          })
        ) : (
          <div className="flex flex-col gap-2">{activeRows.map(renderCard)}</div>
        )}

        {/* Follow-up ambient chips (ask-patient / inspect) */}
        {ambientSuggestedActions.length > 0 ? (
          <AmbientSuggestionChips
            actions={ambientSuggestedActions}
            disabled={isRunning}
            onSelect={onAmbientAction}
            zh={zh}
          />
        ) : null}

        {/* Settled / Dismissed drawer */}
        {settledRows.length > 0 ? (
          <div className="border-t border-border pt-2">
            <Button
              aria-expanded={showSettled}
              className="h-7 w-full justify-between px-2 text-xs text-muted-foreground"
              data-testid="suggestions-settled-toggle"
              onClick={() => setShowSettled(prev => !prev)}
              size="xs"
              type="button"
              variant="ghost"
            >
              <span>{zh ? `已生效 / 已忽略（${settledRows.length}）` : `Committed / Dismissed (${settledRows.length})`}</span>
              {showSettled ? <ChevronUpIcon aria-hidden="true" className="size-3.5" /> : <ChevronDownIcon aria-hidden="true" className="size-3.5" />}
            </Button>
            {showSettled ? (
              <div className="mt-2 flex flex-col gap-2">
                {settledRows.map(renderCard)}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* EMR Human-Edit Conflict AlertDialog */}
      <AlertDialog
        onOpenChange={(next) => { if (!next) setConflictModal(null) }}
        open={conflictModal !== null}
        pending={false}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{zh ? '字段存在医生手改内容' : 'Manual EMR edits detected'}</AlertDialogTitle>
            <AlertDialogDescription>
              {conflictModal !== null
                ? (zh
                    ? `您在中间病历单手动编辑过「${FIELD_LABELS_ZH[conflictModal.suggestion.field]}」，系统默认保护手改不被静默覆盖，请选择合入方式：`
                    : `You manually edited ${conflictModal.suggestion.field}. Choose how to apply the AI suggestion:`)
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {conflictModal !== null ? (
            <div className="space-y-2 text-xs">
              <div>
                <div className="mb-1 font-medium text-muted-foreground">{zh ? '当前手改内容' : 'Current manual text'}</div>
                <div className="max-h-24 overflow-y-auto rounded-md border bg-muted/40 p-2 whitespace-pre-wrap">
                  {conflictModal.currentValue || (zh ? '（空）' : '(empty)')}
                </div>
              </div>
              <div>
                <div className="mb-1 font-medium text-muted-foreground">{zh ? 'AI 建议内容' : 'Suggested text'}</div>
                <div className="max-h-24 overflow-y-auto rounded-md border border-info/30 bg-info/5 p-2 whitespace-pre-wrap">
                  {conflictModal.suggestion.proposedValue}
                </div>
              </div>
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>{zh ? '取消' : 'Cancel'}</AlertDialogCancel>
            {conflictModal !== null ? (
              <>
                <Button
                  onClick={() => {
                    const target = rows.find(r => r.item.id === conflictModal.suggestion.id)
                    setConflictModal(null)
                    if (target) handleAccept(target, { conflictResolution: 'append' })
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {zh ? '追加到末尾' : 'Append'}
                </Button>
                <AlertDialogAction
                  onClick={() => {
                    const target = rows.find(r => r.item.id === conflictModal.suggestion.id)
                    setConflictModal(null)
                    if (target) handleAccept(target, { conflictResolution: 'replace' })
                  }}
                >
                  {zh ? '覆盖为建议内容' : 'Replace'}
                </AlertDialogAction>
              </>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Safety Blocker AlertDialog */}
      <AlertDialog
        onOpenChange={(next) => { if (!next) setBlockerModal(null) }}
        open={blockerModal !== null}
        pending={false}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{zh ? '临床安全红线拦截' : 'Clinical Safety Blocker'}</AlertDialogTitle>
            <AlertDialogDescription>
              {blockerModal?.safetyBlocker ?? ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{zh ? '返回' : 'Back'}</AlertDialogCancel>
            {blockerModal !== null ? (
              <AlertDialogAction
                onClick={() => {
                  const target = rows.find(r => r.item.id === blockerModal.id)
                  setBlockerModal(null)
                  if (target) handleDismiss(target)
                }}
              >
                {zh ? '采纳安全建议 · 忽略此项' : 'Dismiss blocked item'}
              </AlertDialogAction>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Undo Confirmation AlertDialog when clinician manually modified accepted item */}
      <AlertDialog
        onOpenChange={(next) => { if (!next) setUndoConfirmModal(null) }}
        open={undoConfirmModal !== null}
        pending={false}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{zh ? '确认撤销已手改的采纳项？' : 'Undo manually edited item?'}</AlertDialogTitle>
            <AlertDialogDescription>
              {undoConfirmModal !== null
                ? (zh
                    ? `您在采纳「${undoConfirmModal.title}」后已在中间工作区进行了手动调整。确认撤销将还原或移除该草稿项。`
                    : `You edited "${undoConfirmModal.title}" after accepting. Confirming undo will revert or remove that draft item.`)
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{zh ? '保留手改' : 'Keep edits'}</AlertDialogCancel>
            {undoConfirmModal !== null ? (
              <AlertDialogAction
                onClick={() => {
                  const target = rows.find(r => r.item.id === undoConfirmModal.id)
                  setUndoConfirmModal(null)
                  if (target) handleUndo(target, true)
                }}
              >
                {zh ? '确认撤销' : 'Confirm undo'}
              </AlertDialogAction>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
