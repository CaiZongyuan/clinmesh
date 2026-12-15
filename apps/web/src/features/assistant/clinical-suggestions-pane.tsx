import type {
  AgentPendingApproval,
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
  ShieldCheckIcon,
  SparklesIcon,
  StethoscopeIcon,
  Undo2Icon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  reconcileSuggestionVisualState,
  useClinicalSuggestionsBridgeStore,
  type CenterDraftSnapshot,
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
import { ClinicianApprovalCard } from './assistant-turn-components.tsx'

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

/** Extracts concise clinical conclusions from all returned (finalized) outpatient investigation reports. */
export function extractReturnedInvestigationSummaries(
  caseDetail: DoctorCaseDetail | undefined,
  zh: boolean,
): readonly string[] {
  if (caseDetail === undefined) return []
  const lines: string[] = []

  for (const req of caseDetail.laboratoryRequests?.requests ?? []) {
    if (req.status === 'cancelled' || req.report === undefined) continue
    const title = req.laboratoryService?.nameZh ?? req.referenceConcept?.display ?? req.catalogItemId ?? (zh ? '检验项目' : 'Lab')
    const abnormalItems = req.report.results
      .filter(r => r.interpretation !== 'normal')
      .slice(0, 3)
      .map((r) => {
        const valueText = typeof r.value === 'object' && r.value !== null && 'display' in r.value
          ? r.value.display
          : String(r.value)
        const unitText = 'unit' in r && r.unit?.display ? ` ${r.unit.display}` : ''
        return `${r.display || r.code} ${valueText}${unitText}`
      })
    const abnormalNote = abnormalItems.length > 0 ? `（${abnormalItems.join('，')}）` : ''
    lines.push(zh
      ? `${title}（检验第 ${req.report.revisionNumber} 版）：${req.report.conclusion}${abnormalNote}`
      : `${title} (Lab v${req.report.revisionNumber}): ${req.report.conclusion}${abnormalNote}`)
  }

  for (const req of caseDetail.imagingRequests?.requests ?? []) {
    if (req.status === 'cancelled' || req.report === undefined) continue
    lines.push(zh
      ? `${req.service.name}（放射报告第 ${req.report.revisionNumber} 版）：${req.report.impression}`
      : `${req.service.name} (Imaging v${req.report.revisionNumber}): ${req.report.impression}`)
  }

  for (const req of caseDetail.pathologyRequests?.requests ?? []) {
    if (req.status === 'cancelled' || req.report === undefined) continue
    lines.push(zh
      ? `${req.service.name}（病理会诊第 ${req.report.revisionNumber} 版）：${req.report.diagnosis}`
      : `${req.service.name} (Pathology v${req.report.revisionNumber}): ${req.report.diagnosis}`)
  }

  for (const req of caseDetail.examinationRequests?.requests ?? []) {
    if (req.status === 'cancelled' || req.report === undefined) continue
    lines.push(zh
      ? `${req.service.name}（功能检查第 ${req.report.revisionNumber} 版）：${req.report.impression}`
      : `${req.service.name} (Exam v${req.report.revisionNumber}): ${req.report.impression}`)
  }

  return lines
}

/** Projects a deterministic auxiliaryExamination backfill card when investigation reports have returned. */
export function buildPostReportSuggestions(
  caseDetail: DoctorCaseDetail | undefined,
  zh: boolean,
): ClinicalSuggestionItem[] {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') return []
  const summaries = extractReturnedInvestigationSummaries(caseDetail, zh)
  if (summaries.length === 0) return []

  const hasSignedEmr = (caseDetail.clinicalDocument?.signed.length ?? 0) > 0
  const combined = summaries.join('\n')
  const nowIso = new Date().toISOString()

  return [
    {
      id: 'post-report:auxiliaryExamination',
      domain: 'record',
      source: 'cds',
      sourceLabel: zh ? `检查回报 · ${summaries.length} 项` : `${summaries.length} Report(s) Ready`,
      title: zh
        ? (hasSignedEmr ? '回填检查结果至「辅助检查」（修订草稿）' : '回填检查结果至「辅助检查」')
        : (hasSignedEmr ? 'Backfill reports into Auxiliary Exam (revision)' : 'Backfill reports into Auxiliary Exam'),
      status: 'pending',
      field: 'auxiliaryExamination',
      proposedValue: combined,
      mode: 'append',
      rationale: zh
        ? (hasSignedEmr
            ? `已回报 ${summaries.length} 份检验/检查报告。采纳后将写入病历修订草稿并自动展开修订区，供您核对后签署病历修订。`
            : `已回报 ${summaries.length} 份检验/检查报告，可一键回填至结构化病历「辅助检查」栏。`)
        : `${summaries.length} investigation report(s) returned and ready to backfill into Auxiliary Examination.`,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]
}

/** Projects a deterministic diagnosis upgrade card when a preliminary primary diagnosis is blocking prescribing or reports have returned. */
export function buildDiagnosisLifecycleSuggestions(
  caseDetail: DoctorCaseDetail | undefined,
  centerDraft: CenterDraftSnapshot | undefined,
  zh: boolean,
): ClinicalSuggestionItem[] {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') return []
  const recordedPrimary = (caseDetail.diagnosis?.confirmation?.entries ?? []).find(
    entry => entry.role === 'primary',
  )
  if (recordedPrimary === undefined || recordedPrimary.verificationStatus === 'confirmed') {
    return []
  }

  const returnedReportCount = extractReturnedInvestigationSummaries(caseDetail, zh).length
  const hasStagedRx = (
    centerDraft?.prescriptionItems?.length
    ?? caseDetail.medicationConclusion?.draft?.items.length
    ?? 0
  ) > 0
  if (returnedReportCount === 0 && !hasStagedRx) return []

  const nowIso = new Date().toISOString()
  return [
    {
      id: 'dx-lifecycle:confirm-primary',
      domain: 'diagnosis',
      source: 'cds',
      sourceLabel: zh ? '主诊断确证' : 'Confirm Primary Dx',
      title: zh
        ? `将主诊断「${recordedPrimary.display}」更新为「确诊」`
        : `Update primary diagnosis "${recordedPrimary.display}" to Confirmed`,
      status: 'pending',
      catalogItemId: recordedPrimary.catalogItemId,
      code: recordedPrimary.code,
      display: recordedPrimary.display,
      role: 'primary',
      verificationStatus: 'confirmed',
      ...(recordedPrimary.note !== undefined ? { note: recordedPrimary.note } : {}),
      ...(recordedPrimary.referenceConcept !== undefined ? { referenceConcept: recordedPrimary.referenceConcept } : {}),
      rationale: zh
        ? (returnedReportCount > 0
            ? `已回报 ${returnedReportCount} 份检查报告，当前主诊断「${recordedPrimary.display}」仍为待确诊状态。点击「采纳」可将其更新为「确诊」写入诊断草稿，随后点击「去诊断页确认」即可解除处方门禁（如需更换更精确 ICD-10 诊断编码，可点下方「结合结果更新并确证诊断」）。`
            : `当前主诊断「${recordedPrimary.display}」尚未设为「确诊」，系统已阻断正式开具处方。点击「采纳」可将主诊断更新为「确诊」并前往诊断页确认。`)
        : `Primary diagnosis "${recordedPrimary.display}" is not yet confirmed. Accept to stage as Confirmed and unlock prescribing.`,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]
}

/** Builds deterministic diagnosis-lifecycle chips so entering a preliminary diagnosis or confirming primary diagnosis is always 1 click away. */
export function buildDiagnosisLifecycleNextActions(
  caseDetail: DoctorCaseDetail | undefined,
  zh: boolean,
): AmbientSuggestedAction[] {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') return []
  const confirmedEntries = caseDetail.diagnosis?.confirmation?.entries ?? []
  const hasReturnedReports = extractReturnedInvestigationSummaries(caseDetail, zh).length > 0

  if (confirmedEntries.length === 0) {
    const hasClinicalInput = Boolean(caseDetail.clinicalDocument?.draft?.chiefComplaint?.trim())
      || Boolean(caseDetail.clinicalDocument?.draft?.historyOfPresentIllness?.trim())
      || (caseDetail.clinicalDocument?.signed.length ?? 0) > 0
      || (caseDetail.consultation?.turns.length ?? 0) > 0
      || Boolean(caseDetail.presentation?.chiefComplaint?.trim())
    if (!hasClinicalInput) return []
    return [
      {
        id: 'lifecycle-preliminary-diagnosis',
        kind: 'assistant-action',
        label: zh ? '录入初步诊断' : 'Record preliminary diagnosis',
        prompt: '请结合当前问诊主诉、现病史与体征，先调用 macro_search_clinical_catalog({ kind: "diagnosis", queries }) 检索最匹配的真实 ICD-10 诊断目录 ID，调用 propose_clinical_suggestions 推送初步主诊断建议（role: "primary", verificationStatus: "provisional"），并直接保存诊断草稿（encounter_diagnosis_draft_set）后通过 batch_confirm_clinical_orders({ confirmDiagnosis: true }) 发起一张确认卡片供我一键确认录入。',
        requiresConfirmationHint: true,
      },
    ]
  }

  const hasConfirmedPrimary = confirmedEntries.some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )
  if (!hasConfirmedPrimary && !hasReturnedReports) {
    return [
      {
        id: 'lifecycle-confirm-primary-diagnosis',
        kind: 'assistant-action',
        label: zh ? '更新并确证主诊断' : 'Update & confirm primary diagnosis',
        prompt: '当前主诊断尚未确诊。请结合现有病史、体征与临床依据，调用 macro_search_clinical_catalog({ kind: "diagnosis", queries }) 核对最精确的 ICD-10 诊断编码，通过 propose_clinical_suggestions 推送主诊断确证建议（role: "primary", verificationStatus: "confirmed"），并保存诊断草稿（encounter_diagnosis_draft_set）后通过 batch_confirm_clinical_orders({ confirmDiagnosis: true }) 发起一键确认卡片待我审批。',
        requiresConfirmationHint: true,
      },
    ]
  }

  return []
}

/** Builds deterministic post-report next-step action cards (revise EMR, update diagnosis, prescribe). */
export function buildPostReportNextActions(
  caseDetail: DoctorCaseDetail | undefined,
  zh: boolean,
): AmbientSuggestedAction[] {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') return []
  const summaries = extractReturnedInvestigationSummaries(caseDetail, zh)
  if (summaries.length === 0) return []

  const hasSignedEmr = (caseDetail.clinicalDocument?.signed.length ?? 0) > 0
  const hasConfirmedPrimary = (caseDetail.diagnosis?.confirmation?.entries ?? []).some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )
  const rx = caseDetail.medicationConclusion?.prescription
  const hasActiveRx = rx !== undefined && rx.status !== 'withdrawn'
  const hasNoMedication = caseDetail.medicationConclusion?.noMedication !== undefined

  const actions: AmbientSuggestedAction[] = [
    {
      id: 'post-report-revise-emr',
      kind: 'assistant-action',
      label: zh
        ? (hasSignedEmr ? '结合结果修订病历' : '结合结果更新重写病历')
        : (hasSignedEmr ? 'Revise EMR with results' : 'Update EMR with results'),
      prompt: hasSignedEmr
        ? '检查/检验结果已回报，请综合最新报告结论，通过 propose_clinical_suggestions 给出「辅助检查、评估、处置与随访」的病历修订建议（首版病历已签署，写入病历修订草稿待我核对签署修订）。'
        : '检查/检验结果已回报，请综合最新报告结论，通过 propose_clinical_suggestions 更新重写病历的「辅助检查、评估、处置与随访」字段草稿待我采纳。',
      requiresConfirmationHint: hasSignedEmr,
    },
    {
      id: 'post-report-update-diagnosis',
      kind: 'assistant-action',
      label: zh
        ? (hasConfirmedPrimary ? '结合结果复核更新诊断' : '结合结果更新并确证诊断')
        : (hasConfirmedPrimary ? 'Review & update diagnosis' : 'Update & confirm diagnosis'),
      prompt: '检查/检验结果已回报，请结合最新检查结论重新调用 macro_search_clinical_catalog({ kind: "diagnosis", queries }) 检索最精确的 ICD-10 诊断编码，通过 propose_clinical_suggestions 推送更新后的主诊断建议（role: "primary", verificationStatus: "confirmed"），同时用 encounter_diagnosis_draft_set 保存确诊诊断草稿并通过 batch_confirm_clinical_orders({ confirmDiagnosis: true }) 发起一键确认卡片供我直接审批生效。',
      requiresConfirmationHint: true,
    },
  ]

  if (!hasActiveRx && !hasNoMedication) {
    actions.push({
      id: 'post-report-prescribe',
      kind: 'assistant-action',
      label: zh ? '结合结果开具处方' : 'Propose prescription from results',
      prompt: '检查/检验结果已回报，请先核对主诊断是否已确诊、过敏史、肾功能及临床质控红线，再调用 macro_search_clinical_catalog({ kind: "medication", queries }) 优先选用本院药房目录（hospitalMatches）真实 ID 与合规剂量/整包装数量，通过 propose_clinical_suggestions 推送结构化处方用药建议（若无需用药请说明原因并给出建议），供我审阅采纳。',
      requiresConfirmationHint: true,
    })
  }

  return actions
}

/** Projects auto-applied ambient EMR field provenance entries (including reverted ones for 1-click restore). */
function projectAmbientProvenanceSuggestions(
  fieldProvenance: Readonly<Record<string, AmbientFieldProvenance>>,
  zh: boolean,
): { items: ClinicalSuggestionItem[]; revertedIds: Set<string> } {
  const items: ClinicalSuggestionItem[] = []
  const revertedIds = new Set<string>()
  for (const entry of Object.values(fieldProvenance)) {
    if (entry.appliedValue.trim().length === 0) continue
    const labelZh = FIELD_LABELS_ZH[entry.field] ?? entry.field
    const id = `ambient-prov:${entry.field}`
    const isReverted = entry.status === 'reverted'
    if (isReverted) {
      revertedIds.add(id)
    }
    items.push({
      id,
      domain: 'record',
      source: 'ambient',
      sourceLabel: zh ? `随问诊 · 第${entry.roundNumber}轮` : `Ambient · R${entry.roundNumber}`,
      title: zh ? `补充「${labelZh}」` : `Draft ${labelZh}`,
      status: isReverted ? 'pending' : 'accepted',
      autoApplied: !isReverted,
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
  return { items, revertedIds }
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
  readonly postReportNextActions: readonly AmbientSuggestedAction[]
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
  const revertedIds = useClinicalSuggestionsBridgeStore(
    state => (activeCaseId !== null ? state.revertedIdsByCaseId[activeCaseId] : undefined),
  )
  const humanEditedFields = useConsultationAmbientStore(
    state => (activeCaseId !== null
      ? (state.humanEditedFieldsByCaseId[activeCaseId] ?? EMPTY_HUMAN_EDITED_FIELDS)
      : EMPTY_HUMAN_EDITED_FIELDS),
  )

  const { mergedItems, ambientRevertedIds } = useMemo(() => {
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
    const ambientProjection = projectAmbientProvenanceSuggestions(ambientFieldProvenance, zh)
    for (const item of ambientProjection.items) {
      pushUnique(item)
    }
    for (const item of buildPostReportSuggestions(caseDetail, zh)) {
      pushUnique(item)
    }
    for (const item of buildDiagnosisLifecycleSuggestions(caseDetail, centerDraft, zh)) {
      pushUnique(item)
    }
    for (const item of projectCdsPromptSuggestions(promptsQuery.data?.cards, zh)) {
      pushUnique(item)
    }
    return { mergedItems: ordered, ambientRevertedIds: ambientProjection.revertedIds }
  }, [ambientFieldProvenance, caseDetail, centerDraft, promptsQuery.data?.cards, serverSuggestions, zh])

  const postReportNextActions = useMemo(
    () => [
      ...buildDiagnosisLifecycleNextActions(caseDetail, zh),
      ...buildPostReportNextActions(caseDetail, zh),
    ],
    [caseDetail, zh],
  )

  return useMemo(() => {
    const rows: UnifiedSuggestionRow[] = mergedItems.map((item) => ({
      item,
      reconciled: reconcileSuggestionVisualState({
        suggestion: item,
        caseDetail,
        centerDraft,
        undoSnapshot: undoSnapshots?.[item.id],
        optimisticStatus: optimisticStatuses?.[item.id],
        reverted: Boolean(revertedIds?.[item.id]) || ambientRevertedIds.has(item.id),
        humanEditedFields,
      }),
    }))
    const pendingCount = rows.filter(r => r.reconciled.status === 'pending').length
    const serverPendingCount = rows.filter(
      r => r.item.source !== 'cds' && r.reconciled.status === 'pending',
    ).length
    return { rows, pendingCount, serverPendingCount, postReportNextActions }
  }, [
    ambientRevertedIds,
    caseDetail,
    centerDraft,
    humanEditedFields,
    mergedItems,
    optimisticStatuses,
    postReportNextActions,
    revertedIds,
    undoSnapshots,
  ])
}

function isUnhydratedReferencePrescription(item: ClinicalSuggestionItem): boolean {
  return (
    item.domain === 'prescription'
    && item.referenceProduct === undefined
    && item.catalogItemId.startsWith('nhsa-medication-product:')
  )
}

function isSafeToBatchAccept(row: UnifiedSuggestionRow): boolean {
  if (row.reconciled.status !== 'pending') return false
  if (row.item.safetyBlocker !== undefined) return false
  if (row.reconciled.humanEditConflict) return false
  if (row.reconciled.trackConflictReason !== undefined) return false
  if (row.item.domain === 'investigation' && row.item.actionable === false) return false
  if (isUnhydratedReferencePrescription(row.item)) return false
  return true
}

export interface ClinicalSuggestionsPaneProps {
  readonly activeCaseId: string | null
  readonly rows: readonly UnifiedSuggestionRow[]
  readonly pendingApprovals?: readonly AgentPendingApproval[] | undefined
  readonly approvalPending?: boolean | undefined
  readonly onResolveApproval?: ((approvalId: string, approved: boolean) => void) | undefined
  readonly ambientSuggestedActions: readonly AmbientSuggestedAction[]
  readonly postReportNextActions?: readonly AmbientSuggestedAction[] | undefined
  readonly specialtyContext: AssistantSpecialtyContextData
  readonly isRunning: boolean
  readonly zh: boolean
  readonly onOpenGuidelineDrawer: () => void
  readonly onAskAssistantForSuggestions: () => void
  readonly onAmbientAction: (action: AmbientSuggestedAction) => void
  readonly onServerResolve: (suggestionId: string, action: 'accept' | 'undo' | 'dismiss' | 'restore') => void
  readonly onRevertAmbientField: (field: AmbientClinicalDocumentFieldKey, previousValue: string, updatedAt?: string) => void
  readonly onRestoreAmbientField?: ((field: AmbientClinicalDocumentFieldKey, appliedValue: string, updatedAt?: string) => void) | undefined
}

export function ClinicalSuggestionsPane({
  activeCaseId,
  rows,
  pendingApprovals = [],
  approvalPending = false,
  onResolveApproval,
  ambientSuggestedActions,
  postReportNextActions = [],
  specialtyContext,
  isRunning,
  zh,
  onOpenGuidelineDrawer,
  onAskAssistantForSuggestions,
  onAmbientAction,
  onServerResolve,
  onRevertAmbientField,
  onRestoreAmbientField,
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
        || r.reconciled.status === 'modified'
        || r.reconciled.status === 'reverted',
    ),
    [filteredRows],
  )
  const settledRows = useMemo(
    () => filteredRows.filter(
      r => r.reconciled.status === 'committed' || r.reconciled.status === 'dismissed',
    ),
    [filteredRows],
  )

  const combinedNextActions = useMemo(() => {
    const seen = new Set<string>()
    const merged: AmbientSuggestedAction[] = []
    for (const action of postReportNextActions) {
      if (seen.has(action.id)) continue
      seen.add(action.id)
      merged.push(action)
    }
    for (const action of ambientSuggestedActions) {
      if (seen.has(action.id)) continue
      seen.add(action.id)
      merged.push(action)
    }
    return merged
  }, [ambientSuggestedActions, postReportNextActions])

  const safeBatchCandidates = useMemo(
    () => activeRows.filter(isSafeToBatchAccept),
    [activeRows],
  )

  const isAmbientProvId = (id: string) => id.startsWith('ambient-prov:')
  const isClientProjectedId = (id: string) => (
    id.startsWith('cds:') || id.startsWith('post-report:') || id.startsWith('dx-lifecycle:')
  )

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
    if (isUnhydratedReferencePrescription(item)) {
      toast.add({
        type: 'warning',
        title: zh ? '药品目录信息不完整，暂不可直接采纳' : 'Incomplete medication catalog metadata',
        description: zh
          ? '该历史建议缺少国家参考目录校验快照，无法直接加入处方草稿，请忽略并重新生成本院药房处方建议。'
          : 'This legacy suggestion is missing reference product metadata. Dismiss it and regenerate from the hospital formulary.',
      })
      return
    }
    if (item.domain === 'record' && reconciled.humanEditConflict && options?.conflictResolution === undefined) {
      const currentValue = centerDraft?.emrFields?.[item.field] ?? ''
      setConflictModal({ suggestion: item, currentValue })
      return
    }

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.setReverted(activeCaseId, item.id, false)
    bridge.setOptimisticStatus(activeCaseId, item.id, 'accepted')
    bridge.requestApplySuggestion(activeCaseId, item, options)
    if (isAmbientProvId(item.id) && item.domain === 'record') {
      onRestoreAmbientField?.(item.field, item.proposedValue, item.updatedAt)
    } else if (!isClientProjectedId(item.id)) {
      onServerResolve(item.id, 'accept')
    }

    if (!options?.silentToast) {
      toast.add({
        type: 'success',
        title: zh
          ? (reconciled.revisionDraft
              ? `已写入病历修订草稿「${item.title}」，请在病历区核对并提交修订签名`
              : `已采纳「${item.title}」进入中间草稿区`)
          : `Accepted "${item.title}" into draft`,
        action: {
          label: zh ? '撤销' : 'Undo',
          onAction: () => handleUndo(row, true),
        },
      })
    }
  }

  const handleRestoreReverted = (row: UnifiedSuggestionRow) => {
    if (activeCaseId === null) return
    const { item } = row
    if (isAmbientProvId(item.id) && item.domain === 'record') {
      const bridge = useClinicalSuggestionsBridgeStore.getState()
      bridge.setReverted(activeCaseId, item.id, false)
      bridge.setOptimisticStatus(activeCaseId, item.id, 'accepted')
      bridge.requestApplySuggestion(activeCaseId, item, { conflictResolution: 'replace' })
      onRestoreAmbientField?.(item.field, item.proposedValue, item.updatedAt)
      toast.add({
        type: 'success',
        title: zh ? `已复原「${item.title}」至中间草稿区` : `Restored "${item.title}" to draft`,
      })
      return
    }
    handleAccept(row)
  }

  const handleUndo = (row: UnifiedSuggestionRow, force = false) => {
    if (activeCaseId === null) return
    const { item, reconciled } = row

    if (reconciled.status === 'modified' && !force) {
      setUndoConfirmModal(item)
      return
    }

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.setReverted(activeCaseId, item.id, true)
    bridge.setOptimisticStatus(activeCaseId, item.id, 'pending')
    bridge.requestUndoSuggestion(activeCaseId, item, { force })

    if (isAmbientProvId(item.id) && item.domain === 'record') {
      onRevertAmbientField(item.field, item.previousValue ?? '', item.updatedAt)
    } else if (!isClientProjectedId(item.id)) {
      onServerResolve(item.id, 'undo')
    }
    toast.add({
      type: 'info',
      title: zh ? `已撤销「${item.title}」` : `Reverted "${item.title}"`,
      action: {
        label: zh ? '复原' : 'Restore',
        onAction: () => handleRestoreReverted(row),
      },
    })
  }

  const handleDismiss = (row: UnifiedSuggestionRow) => {
    if (activeCaseId === null) return
    const { item } = row
    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.setReverted(activeCaseId, item.id, false)
    bridge.setOptimisticStatus(activeCaseId, item.id, 'dismissed')
    if (!isAmbientProvId(item.id) && !isClientProjectedId(item.id)) {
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
    bridge.setReverted(activeCaseId, item.id, false)
    bridge.setOptimisticStatus(activeCaseId, item.id, 'pending')
    if (!isAmbientProvId(item.id) && !isClientProjectedId(item.id)) {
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
        if (reconciled.revisionDraft) {
          return (
            <Badge variant="warning">
              {zh ? '已入修订草稿 · 待签修订' : 'In revision draft'}
            </Badge>
          )
        }
        return (
          <Badge variant="success">
            {item.autoApplied ? (zh ? '已自动写入草稿' : 'Auto-drafted') : (zh ? '已采纳 · 草稿中' : 'In draft')}
          </Badge>
        )
      }
      if (status === 'modified') {
        return <Badge variant="warning">{zh ? '已采纳（已手改）' : 'Edited'}</Badge>
      }
      if (status === 'reverted') {
        return <Badge variant="secondary">{zh ? '已撤销' : 'Reverted'}</Badge>
      }
      if (status === 'committed') {
        return <Badge variant="success">{zh ? '已正式生效 ✓' : 'Committed ✓'}</Badge>
      }
      return <Badge variant="secondary">{zh ? '已忽略' : 'Dismissed'}</Badge>
    })()

    const cardAccentClass = status === 'pending'
      ? (item.safetyBlocker !== undefined ? 'border-l-[3px] border-l-destructive' : 'border-l-[3px] border-l-info')
      : status === 'accepted'
        ? (reconciled.revisionDraft ? 'border-l-[3px] border-l-warning bg-warning/5' : 'border-l-[3px] border-l-success bg-success/5')
        : status === 'modified'
          ? 'border-l-[3px] border-l-warning bg-warning/5'
          : status === 'reverted'
            ? 'border-l-[3px] border-l-muted-foreground/45 bg-muted/40'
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
            <div className="space-y-0.5 tabular-nums">
              <div>
                <span>{item.doseText} · {item.frequencyCode} · {item.routeCode} · {item.courseDays}{zh ? '天' : 'd'} · {item.quantity}{zh ? '（整包装）' : ''}</span>
                <span className="ml-1 text-muted-foreground">
                  ({item.sourceTrack === 'reference' ? (zh ? '国家参考目录' : 'Reference') : (zh ? '本院药房' : 'Hospital')})
                </span>
              </div>
              {item.instructions ? (
                <div className="text-[11px] text-muted-foreground">{zh ? '嘱托：' : 'Note: '}{item.instructions}</div>
              ) : null}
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
        ) : isUnhydratedReferencePrescription(item) ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-[11.5px] text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {zh
                ? '该历史建议缺少国家参考目录校验快照，暂不可直接开具，请忽略并重新生成本院药房处方建议。'
                : 'Legacy suggestion missing verified reference catalog metadata; dismiss and regenerate.'}
            </span>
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
                  {item.domain === 'diagnosis'
                    ? (zh ? '去诊断页确认' : 'Confirm in Dx')
                    : (zh ? '去核对' : 'Inspect')}
                  <ArrowRightIcon aria-hidden="true" className="size-3" />
                </Button>
              </>
            ) : status === 'reverted' ? (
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
                  className="h-6 gap-1 border-info/40 bg-info/10 px-2 text-[11.5px] text-info hover:bg-info/15 hover:text-info"
                  data-testid={`suggestion-restore-${item.id}`}
                  onClick={() => handleRestoreReverted(row)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <RotateCcwIcon aria-hidden="true" className="size-3" />
                  {zh ? '复原' : 'Restore'}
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
        {/* High-risk pending clinician approval cards directly actionable inside Smart Suggestions */}
        {pendingApprovals.length > 0 ? (
          <section className="flex flex-col gap-2" data-testid="suggestions-approvals-stack">
            <div className="flex items-center justify-between gap-2 px-0.5 text-[11.5px] font-semibold text-warning">
              <span className="flex items-center gap-1">
                <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
                {zh ? `待医生确认（高危操作 · ${pendingApprovals.length}）` : `Awaiting approval (${pendingApprovals.length})`}
              </span>
            </div>
            {pendingApprovals.map(approval => (
              <ClinicianApprovalCard
                approval={approval}
                key={approval.approvalId}
                onDecision={(approvalId, approved) => onResolveApproval?.(approvalId, approved)}
                pending={approvalPending}
                zh={zh}
              />
            ))}
          </section>
        ) : null}

        {activeCaseId === null ? (
          <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            {zh ? '请先在左侧选择一位接诊中患者，智能建议将自动绑定当前病例。' : 'Select an active patient to view clinical suggestions.'}
          </div>
        ) : activeRows.length === 0 && pendingApprovals.length === 0 ? (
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
        ) : activeRows.length > 0 ? (
          filter === 'all' ? (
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
          )
        ) : null}

        {/* Next-step actionable chips (post-report EMR revision / diagnosis / Rx + ambient follow-ups) */}
        {combinedNextActions.length > 0 ? (
          <AmbientSuggestionChips
            actions={combinedNextActions}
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
