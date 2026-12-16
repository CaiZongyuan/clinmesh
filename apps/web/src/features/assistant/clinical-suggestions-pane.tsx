import type {
  AgentPendingApproval,
  AmbientClinicalDocumentFieldKey,
  AmbientFieldProvenance,
  AmbientSuggestedAction,
  ClinicalOverview,
  ClinicalOverviewTone,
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
import { useEffect, useMemo, useState } from 'react'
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
import {
  deriveLiveClinicalOverview,
  type OverviewCardKey,
} from './clinical-overview-model.ts'
import type { ActiveAmbientMilestoneInfo } from './use-consultation-ambient-bridge.ts'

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
  'diagnosis',
  'investigation',
  'prescription',
  'record',
]

function overviewToneBadgeVariant(
  tone: ClinicalOverviewTone,
): 'secondary' | 'info' | 'success' | 'warning' | 'destructive' {
  switch (tone) {
    case 'info':
      return 'info'
    case 'success':
      return 'success'
    case 'warning':
      return 'warning'
    case 'danger':
      return 'destructive'
    default:
      return 'secondary'
  }
}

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
        if (
          (ruleItem.catalogItemKind !== 'laboratory'
            && ruleItem.catalogItemKind !== 'examination'
            && ruleItem.catalogItemKind !== 'imaging'
            && ruleItem.catalogItemKind !== 'pathology')
          || !ruleItem.catalogItemId
        ) continue
        const subKind: ClinicalSuggestionInvestigationSubKind = ruleItem.catalogItemKind
        const isLab = subKind === 'laboratory'
        const isPathology = subKind === 'pathology'
        const allowed = ruleItem.allowedIndicationCodes ?? []
        const indicationCode = allowed.length === 0 || allowed.includes('clinical-evaluation')
          ? 'clinical-evaluation'
          : allowed[0]!
        const priceText = formatPriceFen(ruleItem.reviewedService?.outpatientBilling?.priceFen)
        const actionable = ruleItem.reviewedService !== null && ruleItem.reviewedService !== undefined
        items.push({
          id: `cds:${card.cardId}#${ruleItem.id}`,
          domain: 'investigation',
          subKind,
          source: 'cds',
          sourceLabel: zh ? '专病规则' : 'CDS Rule',
          title: ruleItem.labelZh,
          status: 'pending',
          ...(actionable ? { autoApplied: true } : {}),
          catalogItemId: ruleItem.catalogItemId,
          display: ruleItem.labelZh,
          ...(isLab ? { indicationCode } : {}),
          ...(isPathology
            ? { purpose: ruleItem.purposeZh ?? ruleItem.labelZh }
            : ruleItem.purposeZh
              ? { indication: ruleItem.purposeZh }
              : !isLab
                ? { indication: ruleItem.labelZh }
                : {}),
          ...(priceText !== undefined ? { priceText } : {}),
          ...(ruleItem.reviewedService !== null && ruleItem.reviewedService !== undefined
            ? { reviewedService: ruleItem.reviewedService }
            : {}),
          actionable,
          ...(!actionable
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

export type OutpatientWorkflowStage =
  | 'awaiting-consultation'
  | 'sign-first-emr'
  | 'preliminary-diagnosis'
  | 'order-investigations'
  | 'awaiting-reports'
  | 'confirm-diagnosis'
  | 'revise-emr'
  | 'treatment-or-referral'
  | 'complete-encounter'

const SEVERE_DIAGNOSIS_PREFIXES = ['I20', 'I21', 'I22', 'I26', 'I50', 'I60', 'I61', 'I63', 'J96', 'R57', 'A41'] as const

function hasMeaningfulEmrDraftContent(
  caseDetail: DoctorCaseDetail | undefined,
  centerDraft: CenterDraftSnapshot | undefined,
  ambientFieldProvenance?: Readonly<Record<string, AmbientFieldProvenance>>,
): boolean {
  if ((caseDetail?.clinicalDocument?.signed.length ?? 0) > 0) return true
  if (ambientFieldProvenance !== undefined && Object.keys(ambientFieldProvenance).length > 0) return true
  const checkMap = (fields: Readonly<Record<string, unknown>> | undefined): boolean => {
    if (fields === undefined) return false
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (trimmed.length === 0) continue
      if (key === 'auxiliaryExamination' && trimmed === '无特殊辅助检查结果') continue
      return true
    }
    return false
  }
  return checkMap(caseDetail?.clinicalDocument?.draft as Record<string, unknown> | undefined)
    || checkMap(centerDraft?.emrFields as Record<string, unknown> | undefined)
}

function countActiveInvestigations(caseDetail: DoctorCaseDetail | undefined): number {
  if (caseDetail === undefined) return 0
  return (
    (caseDetail.laboratoryRequests?.requests ?? []).filter(r => r.status !== 'cancelled').length
    + (caseDetail.imagingRequests?.requests ?? []).filter(r => r.status !== 'cancelled').length
    + (caseDetail.pathologyRequests?.requests ?? []).filter(r => r.status !== 'cancelled').length
    + (caseDetail.examinationRequests?.requests ?? []).filter(r => r.status !== 'cancelled').length
  )
}

function isSevereOrCriticalOutpatientCase(caseDetail: DoctorCaseDetail): boolean {
  const acuity = caseDetail.triage?.acuityCode
  if (acuity === 'level-1' || acuity === 'level-2') return true
  const entries = caseDetail.diagnosis?.confirmation?.entries ?? []
  if (entries.some(e => e.verificationStatus !== 'refuted' && SEVERE_DIAGNOSIS_PREFIXES.some(prefix => e.code.toUpperCase().startsWith(prefix)))) {
    return true
  }
  const hasCriticalConclusion = (caseDetail.laboratoryRequests?.requests ?? []).some(
    req => req.status !== 'cancelled' && req.report !== undefined && /危急值|心肌梗死|急性冠脉|肺栓塞|休克/.test(req.report.conclusion),
  )
  return hasCriticalConclusion
}

/**
 * Derives the exact outpatient clinical workflow stage strictly following:
 * 问诊 -> AI记录病历 -> 签署首版病历 -> 录入初步诊断 -> 开具检查 -> 结合报告确证主诊断 -> 更新并签署病历第二版 -> 开具处方或严重转院 -> 完诊.
 */
export function deriveOutpatientWorkflowStage(
  caseDetail: DoctorCaseDetail | undefined,
  centerDraft?: CenterDraftSnapshot | undefined,
  ambientFieldProvenance?: Readonly<Record<string, AmbientFieldProvenance>>,
): OutpatientWorkflowStage {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') {
    return 'awaiting-consultation'
  }
  const signedDocs = caseDetail.clinicalDocument?.signed ?? []
  const hasFirstSignedEmr = signedDocs.length >= 1
  const hasSecondSignedEmr = signedDocs.length >= 2 || signedDocs.some(doc => doc.revisionNumber >= 2)
  const hasConsultation = (caseDetail.consultation?.turns.length ?? 0) > 0
  const hasRecordedEmr = hasMeaningfulEmrDraftContent(caseDetail, centerDraft, ambientFieldProvenance)

  // Stage 0: Just entered consultation room (no consultation yet or EMR not yet recorded) -> show nothing
  if (!hasFirstSignedEmr && (!hasConsultation || !hasRecordedEmr)) {
    return 'awaiting-consultation'
  }
  // Stage 1: Consultation started and at least one EMR draft recorded -> polish & sign first EMR
  if (!hasFirstSignedEmr) {
    return 'sign-first-emr'
  }

  const confirmedEntries = caseDetail.diagnosis?.confirmation?.entries ?? []
  const hasRecordedDiagnosis = confirmedEntries.length > 0
  // Stage 2: First EMR signed, no preliminary diagnosis yet
  if (!hasRecordedDiagnosis) {
    return 'preliminary-diagnosis'
  }

  const hasConfirmedPrimary = confirmedEntries.some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )
  const activeInvestigations = countActiveInvestigations(caseDetail)
  const returnedReports = extractReturnedInvestigationSummaries(caseDetail, true).length
  const hasReturnedReports = returnedReports > 0

  // Stage 5: Reports returned & primary diagnosis still provisional -> confirm primary diagnosis FIRST
  if (hasReturnedReports && !hasConfirmedPrimary) {
    return 'confirm-diagnosis'
  }

  // Stage 3 & 4: Preliminary diagnosis recorded, awaiting orders or reports
  if (!hasConfirmedPrimary) {
    return activeInvestigations === 0 ? 'order-investigations' : 'awaiting-reports'
  }

  // Stage 6: Primary diagnosis confirmed & reports returned, 2nd EMR not yet signed -> revise & sign 2nd EMR
  if (hasReturnedReports && !hasSecondSignedEmr) {
    return 'revise-emr'
  }

  // Stage 7: Primary diagnosis confirmed (+ 2nd EMR revision signed if reports returned) -> Prescribe or Admit/Refer
  const rx = caseDetail.medicationConclusion?.prescription
  const hasActiveRx = rx !== undefined && rx.status !== 'withdrawn'
  const hasNoMedication = caseDetail.medicationConclusion?.noMedication !== undefined
  if (!hasActiveRx && !hasNoMedication) {
    return 'treatment-or-referral'
  }

  // Stage 8: Treatment concluded -> Complete encounter
  return 'complete-encounter'
}

/** Projects a deterministic auxiliaryExamination backfill card after primary diagnosis is confirmed and 2nd EMR revision is not yet signed. */
export function buildPostReportSuggestions(
  caseDetail: DoctorCaseDetail | undefined,
  zh: boolean,
): ClinicalSuggestionItem[] {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') return []
  const signedDocs = caseDetail.clinicalDocument?.signed ?? []
  if (signedDocs.length === 0) return []
  const hasSecondSignedEmr = signedDocs.length >= 2 || signedDocs.some(doc => doc.revisionNumber >= 2)
  if (hasSecondSignedEmr) return []
  const hasConfirmedPrimary = (caseDetail.diagnosis?.confirmation?.entries ?? []).some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )
  if (!hasConfirmedPrimary) return []
  const summaries = extractReturnedInvestigationSummaries(caseDetail, zh)
  if (summaries.length === 0) return []

  const combined = summaries.join('\n')
  const nowIso = new Date().toISOString()

  return [
    {
      id: 'post-report:auxiliaryExamination',
      domain: 'record',
      source: 'cds',
      sourceLabel: zh ? `检查回报 · ${summaries.length} 项` : `${summaries.length} Report(s) Ready`,
      title: zh
        ? '回填检查结果至「辅助检查」（第二版修订草稿）'
        : 'Backfill reports into Auxiliary Exam (2nd revision)',
      status: 'pending',
      field: 'auxiliaryExamination',
      proposedValue: combined,
      mode: 'append',
      rationale: zh
        ? `已回报 ${summaries.length} 份检验/检查报告，结果已自动回填至「辅助检查」修订草稿。请在中间病历页结合最新结果补充评估、处置与随访后提交修订签名。`
        : `${summaries.length} investigation report(s) returned and staged in Auxiliary Exam revision draft. Review assessment/disposition/follow-up and sign in the EMR workspace.`,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]
}

/** Projects a deterministic diagnosis upgrade card when first EMR is signed, a preliminary primary diagnosis exists, and reports have returned (or Rx draft is blocked). */
export function buildDiagnosisLifecycleSuggestions(
  caseDetail: DoctorCaseDetail | undefined,
  centerDraft: CenterDraftSnapshot | undefined,
  zh: boolean,
): ClinicalSuggestionItem[] {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') return []
  if ((caseDetail.clinicalDocument?.signed.length ?? 0) === 0) return []
  const recordedPrimary = (caseDetail.diagnosis?.confirmation?.entries ?? []).find(
    entry => entry.role === 'primary',
  )
  if (recordedPrimary === undefined || recordedPrimary.verificationStatus === 'confirmed') {
    return []
  }
  const stagedEntries = centerDraft?.diagnosisEntries ?? caseDetail.diagnosis?.draft?.entries ?? []
  const hasReplacementConfirmedPrimary = stagedEntries.some(
    entry => entry.role === 'primary'
      && entry.verificationStatus === 'confirmed'
      && entry.catalogItemId !== recordedPrimary.catalogItemId,
  )
  if (hasReplacementConfirmedPrimary) {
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
            ? `已回报 ${returnedReportCount} 份检查报告，已自动将主诊断「${recordedPrimary.display}」以「确诊」状态录入诊断草稿，请前往中间诊断页核对并点击确认（如需更换更精确 ICD-10 诊断编码，可先让 AI 结合结果重新推荐诊断草稿）。`
            : `当前主诊断「${recordedPrimary.display}」尚未设为「确诊」，已自动以「确诊」状态录入诊断草稿，请前往中间诊断页核对确认以解除处方门禁。`)
        : `Primary diagnosis "${recordedPrimary.display}" is staged as Confirmed in the diagnosis draft. Inspect and confirm in the Diagnosis workspace.`,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]
}

function getEmrRevisionReadiness(
  caseDetail: DoctorCaseDetail,
  centerDraft: CenterDraftSnapshot | undefined,
): { hasAnyDraftDiff: boolean; hasCompletePostReportRevision: boolean } {
  const latestSigned = (caseDetail.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
  if (latestSigned === undefined) {
    return { hasAnyDraftDiff: false, hasCompletePostReportRevision: false }
  }
  const draftSource = (centerDraft?.emrFields ?? caseDetail.clinicalDocument?.draft) as
    | Readonly<Record<string, unknown>>
    | undefined
  if (draftSource === undefined) {
    return { hasAnyDraftDiff: false, hasCompletePostReportRevision: false }
  }
  const readField = (source: Readonly<Record<string, unknown>>, field: AmbientClinicalDocumentFieldKey) =>
    typeof source[field] === 'string' ? source[field].trim() : ''
  const signedRecord = latestSigned.content as Readonly<Record<string, unknown>>
  let hasAnyDraftDiff = false
  for (const field of Object.keys(FIELD_LABELS_ZH) as Array<AmbientClinicalDocumentFieldKey>) {
    const draftVal = readField(draftSource, field)
    const signedVal = readField(signedRecord, field)
    if (draftVal.length > 0 && draftVal !== signedVal) {
      hasAnyDraftDiff = true
      break
    }
  }
  if (!hasAnyDraftDiff) {
    return { hasAnyDraftDiff: false, hasCompletePostReportRevision: false }
  }
  const draftAssessment = readField(draftSource, 'assessment')
  const signedAssessment = readField(signedRecord, 'assessment')
  const draftDisposition = readField(draftSource, 'disposition')
  const signedDisposition = readField(signedRecord, 'disposition')
  const draftFollowUp = readField(draftSource, 'followUp')
  const signedFollowUp = readField(signedRecord, 'followUp')
  const assessmentUpdated = draftAssessment.length >= 2 && draftAssessment !== signedAssessment
  const dispositionReady = draftDisposition.length >= 2 && (signedDisposition.length < 2 || draftDisposition !== signedDisposition)
  const followUpReady = draftFollowUp.length >= 2 && (signedFollowUp.length < 2 || draftFollowUp !== signedFollowUp)
  return {
    hasAnyDraftDiff: true,
    hasCompletePostReportRevision: assessmentUpdated && dispositionReady && followUpReady,
  }
}

function normalizeActionLabel(label: string): string {
  return label
    .trim()
    .toLocaleLowerCase()
    .replace(/[\s·\-—_:：,，.。/（）()「」【】]+/g, '')
}

/**
 * Builds deterministic stage-gated next-step chips strictly aligned with the outpatient clinical workflow:
 * 0. 刚进诊室（未问诊 / 未录病历）-> 空
 * 1. 已问诊 + 已录病历 -> 整理并签署首版病历
 * 2. 首版病历已签 -> 录入初步诊断
 * 3. 初步诊断已录 -> 开具检验检查
 * 4. 等待检查回报 -> 静默等待（不提前跳转）
 * 5. 检查回报 -> 先结合结果更新并确证主诊断
 * 6. 主诊断已确诊 -> 再结合报告与确诊诊断更新并签署第二版病历
 * 7. 第二版病历已签 + 主诊断已确诊 -> 开具处方（危重病例附 去开具住院证 / 转院）
 * 8. 已完成处方/无需用药 -> 去核对完诊清单并完诊
 */
export function buildOutpatientStageNextActions(
  caseDetail: DoctorCaseDetail | undefined,
  centerDraft: CenterDraftSnapshot | undefined,
  ambientFieldProvenance: Readonly<Record<string, AmbientFieldProvenance>> | undefined,
  zh: boolean,
): AmbientSuggestedAction[] {
  if (caseDetail === undefined || caseDetail.encounter.status !== 'in-progress') return []
  const stage = deriveOutpatientWorkflowStage(caseDetail, centerDraft, ambientFieldProvenance)

  if (stage === 'awaiting-consultation' || stage === 'awaiting-reports') {
    return []
  }

  if (stage === 'sign-first-emr') {
    return [
      {
        id: 'stage-draft-first-emr',
        kind: 'assistant-action',
        label: zh ? 'AI 整理首版病历草稿' : 'AI polish 1st EMR draft',
        prompt: '请结合当前问诊对话，核对并补全首版门诊病历草稿的主诉（chiefComplaint）、现病史（historyOfPresentIllness）、初步评估（assessment）及已获知的既往/过敏史（保护医生手改字段、严禁编造体格检查 physicalExamination；检查结果未回或最终方案未定时，处置 disposition 与随访 followUp 可先留空，留待后续终版病历补齐），仅调用 macro_clinical_document_patch_draft 保存草稿后简明汇报整理要点；严禁调用 batch_confirm_clinical_orders 或任何正式签署工具，由医生前往病历页自行核对并签署。',
      },
      {
        id: 'stage-jump-sign-first-emr',
        kind: 'inspect-record',
        label: zh ? '去病历页核对签署' : 'Sign in EMR',
        target: 'record',
      },
    ]
  }

  if (stage === 'preliminary-diagnosis') {
    const hasStagedDxDraft = (caseDetail.diagnosis?.draft?.entries.length ?? 0) > 0
      || (centerDraft?.diagnosisEntries?.length ?? 0) > 0
    const actions: AmbientSuggestedAction[] = []
    if (!hasStagedDxDraft) {
      actions.push({
        id: 'stage-preliminary-diagnosis',
        kind: 'assistant-action',
        label: zh ? 'AI 推荐并录入初步诊断' : 'AI draft preliminary Dx',
        prompt: '首版病历已签署。请结合当前问诊主诉、现病史与体征，先调用 macro_search_clinical_catalog({ kind: "diagnosis", queries }) 检索最匹配的真实 ICD-10 诊断目录 ID，调用 encounter_diagnosis_draft_set 保存初步主诊断草稿（role: "primary", verificationStatus: "provisional"）并通过 propose_clinical_suggestions 推送结构化诊断建议；严禁调用 batch_confirm_clinical_orders 或 encounter_diagnosis_confirm，由医生前往诊断页自行核对确认。',
      })
    }
    actions.push({
      id: 'stage-jump-preliminary-diagnosis',
      kind: 'inspect-record',
      label: hasStagedDxDraft
        ? (zh ? '去诊断页核对确认' : 'Confirm in Diagnosis')
        : (zh ? '去诊断页录入确认' : 'Record & confirm in Dx'),
      target: 'diagnosis',
    })
    return actions
  }

  if (stage === 'order-investigations') {
    return [
      {
        id: 'stage-order-investigations',
        kind: 'assistant-action',
        label: zh ? 'AI 推荐检验检查清单' : 'AI suggest investigations',
        prompt: '首版病历已签署且初步诊断已录入。请结合当前初步诊断与专病路径，先调用 macro_search_clinical_catalog 检索本院可开立的检验、功能检查（如心电图/心脏超声）及影像目录，仅通过 propose_clinical_suggestions 推送本次所需的检验检查建议（附真实目录 ID 与价格，系统将自动填入待开清单）；严禁调用 batch_confirm_clinical_orders 或任何正式开立工具，由医生前往检验检查页自行勾选开具。',
      },
      {
        id: 'stage-jump-order-investigations',
        kind: 'inspect-record',
        label: zh ? '去检验检查页开具' : 'Order in Investigations',
        target: 'laboratory',
      },
    ]
  }

  if (stage === 'confirm-diagnosis') {
    const recordedPrimaryId = (caseDetail.diagnosis?.confirmation?.entries ?? []).find(
      entry => entry.role === 'primary',
    )?.catalogItemId
    const stagedDxEntries = caseDetail.diagnosis?.draft?.entries ?? centerDraft?.diagnosisEntries ?? []
    const stagedConfirmedPrimary = stagedDxEntries.find(
      entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
    )
    const hasRefinedConfirmedPrimaryDx = stagedConfirmedPrimary !== undefined
      && stagedConfirmedPrimary.catalogItemId !== recordedPrimaryId
    const actions: AmbientSuggestedAction[] = []
    if (!hasRefinedConfirmedPrimaryDx) {
      actions.push({
        id: 'post-report-update-diagnosis',
        kind: 'assistant-action',
        label: zh ? 'AI 结合结果推荐确诊诊断' : 'AI suggest confirmed Dx',
        prompt: '检查/检验结果已回报，请结合最新检查结论重新调用 macro_search_clinical_catalog({ kind: "diagnosis", queries }) 检索最精确的 ICD-10 诊断编码，调用 encounter_diagnosis_draft_set 保存更新后的确诊诊断草稿（role: "primary", verificationStatus: "confirmed"）并通过 propose_clinical_suggestions 推送结构化诊断建议；严禁调用 batch_confirm_clinical_orders 或 encounter_diagnosis_confirm，由医生前往诊断页自行核对确认。',
      })
    }
    actions.push({
      id: 'stage-jump-confirm-diagnosis',
      kind: 'inspect-record',
      label: zh ? '去诊断页确证主诊断' : 'Confirm primary Dx',
      target: 'diagnosis',
    })
    return actions
  }

  if (stage === 'revise-emr') {
    const { hasAnyDraftDiff, hasCompletePostReportRevision } = getEmrRevisionReadiness(caseDetail, centerDraft)
    const actions: AmbientSuggestedAction[] = []
    if (!hasCompletePostReportRevision) {
      actions.push({
        id: 'post-report-revise-emr',
        kind: 'assistant-action',
        label: hasAnyDraftDiff
          ? (zh ? 'AI 完善评估/处置草稿' : 'AI update assessment & plan')
          : (zh ? 'AI 结合报告起草第二版病历' : 'AI draft 2nd EMR revision'),
        prompt: hasAnyDraftDiff
          ? '主诊断已确诊且检查/检验结果已回填至草稿，但评估、处置或随访尚未结合最新报告与确诊诊断更新。请保留已回填的辅助检查内容，仅调用 macro_clinical_document_patch_draft 结合最新检查报告与已确诊主诊断同步更新「评估（assessment）、处置（disposition）与随访（followUp）」（不可仅停留在辅助检查）；严禁调用 batch_confirm_clinical_orders 或任何正式签署工具，由医生前往病历页自行核对并提交修订签名。'
          : '主诊断已确诊且检查/检验结果已回报，请综合最新报告结论与已确诊主诊断，仅调用 macro_clinical_document_patch_draft 同步更新「辅助检查（auxiliaryExamination）、评估（assessment）、处置（disposition）与随访（followUp）」形成第二版病历修订草稿；严禁调用 batch_confirm_clinical_orders 或任何正式签署工具，由医生前往病历页自行核对并提交修订签名。',
      })
    }
    actions.push({
      id: 'stage-jump-revise-emr',
      kind: 'inspect-record',
      label: zh ? '去病历页签署修订' : 'Sign revision in EMR',
      target: 'record',
    })
    return actions
  }

  const severe = isSevereOrCriticalOutpatientCase(caseDetail)

  if (stage === 'treatment-or-referral') {
    const hasStagedRxDraft = (caseDetail.medicationConclusion?.draft?.items.length ?? 0) > 0
      || (centerDraft?.prescriptionItems?.length ?? 0) > 0
    const actions: AmbientSuggestedAction[] = []
    if (!hasStagedRxDraft) {
      actions.push({
        id: 'post-report-prescribe',
        kind: 'assistant-action',
        label: zh ? 'AI 推荐本院处方草稿' : 'AI draft prescription',
        prompt: '当前病历与主诊断均已完成，无需再次修改或更新病历。请先调用 macro_safety_completion_audit 核对过敏史、肾功能及临床质控红线，再调用 macro_search_clinical_catalog({ kind: "medication", queries }) 优先选用本院药房目录（hospitalMatches）真实 ID 与合规剂量/整包装数量，通过 propose_clinical_suggestions 推送结构化处方用药建议并保存处方草稿（encounter_prescription_draft_set）；严禁调用 batch_confirm_clinical_orders、encounter_prescription_issue 或修改病历，由医生前往处方页自行核对并签发处方。',
      })
    }
    actions.push({
      id: 'stage-jump-prescribe',
      kind: 'inspect-record',
      label: zh ? '去处方页签发' : 'Issue in Prescription',
      target: 'prescription',
    })
    if (severe) {
      actions.push({
        id: 'stage-jump-inpatient-referral',
        kind: 'inspect-record',
        label: zh ? '去开具住院证 / 转院' : 'Open admission referral',
        target: 'inpatient-referral',
      })
    }
    return actions
  }

  // stage === 'complete-encounter'
  const latestSignedDoc = (caseDetail.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
  const latestDispositionMissing = typeof latestSignedDoc?.content?.disposition === 'string'
    && latestSignedDoc.content.disposition.trim().length < 2
  const latestFollowUpMissing = typeof latestSignedDoc?.content?.followUp === 'string'
    && latestSignedDoc.content.followUp.trim().length < 2
  const actions: AmbientSuggestedAction[] = []
  if (latestDispositionMissing || latestFollowUpMissing) {
    actions.push({
      id: 'stage-complete-emr-plan',
      kind: 'assistant-action',
      label: zh ? 'AI 补齐病历处置与随访草稿' : 'AI draft disposition & follow-up',
      prompt: '当前已签病历尚缺完诊必需的「处置（disposition）」或「随访（followUp）」。请结合已确认主诊断、检查结论与处方/处置方案，仅调用 macro_clinical_document_patch_draft 补齐并更新「评估、处置与随访」修订草稿；严禁调用 batch_confirm_clinical_orders 或任何正式签署工具，由医生前往病历页自行核对并签署终版。',
    })
    actions.push({
      id: 'stage-jump-complete-emr-plan',
      kind: 'inspect-record',
      label: zh ? '去病历页签署终版' : 'Sign final EMR',
      target: 'record',
    })
  }
  actions.push({
    id: 'stage-jump-complete-encounter',
    kind: 'inspect-record',
    label: zh ? '去核对完诊清单并完诊' : 'Review & complete visit',
    target: 'complete-encounter',
  })
  if (severe) {
    actions.push({
      id: 'stage-jump-inpatient-referral',
      kind: 'inspect-record',
      label: zh ? '去开具住院证 / 转院' : 'Open admission referral',
      target: 'inpatient-referral',
    })
  }
  return actions
}

/** Backwards-compatible helper delegating to the unified 8-stage workflow engine. */
export function buildPostReportNextActions(
  caseDetail: DoctorCaseDetail | undefined,
  zh: boolean,
): AmbientSuggestedAction[] {
  return buildOutpatientStageNextActions(caseDetail, undefined, undefined, zh)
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
  readonly canAutoAccept: boolean
  readonly existingPrescriptionTrack: 'hospital' | 'reference' | undefined
  readonly caseDetail: DoctorCaseDetail | undefined
  readonly workflowStage: OutpatientWorkflowStage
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
    const hasServerConfirmedPrimaryUpgrade = ordered.some(
      item => item.domain === 'diagnosis'
        && item.status !== 'dismissed'
        && item.role === 'primary'
        && item.verificationStatus === 'confirmed',
    )
    if (!hasServerConfirmedPrimaryUpgrade) {
      for (const item of buildDiagnosisLifecycleSuggestions(caseDetail, centerDraft, zh)) {
        pushUnique(item)
      }
    }
    // Only project CDS rule-out investigation cards after first EMR is signed & preliminary diagnosis is recorded (Stage 3+).
    const readyForInvestigations = (caseDetail?.clinicalDocument?.signed.length ?? 0) >= 1
      && (caseDetail?.diagnosis?.confirmation?.entries.length ?? 0) >= 1
    if (readyForInvestigations) {
      for (const item of projectCdsPromptSuggestions(promptsQuery.data?.cards, zh)) {
        pushUnique(item)
      }
    }
    return { mergedItems: ordered, ambientRevertedIds: ambientProjection.revertedIds }
  }, [ambientFieldProvenance, caseDetail, centerDraft, promptsQuery.data?.cards, serverSuggestions, zh])

  const workflowStage = useMemo(
    () => deriveOutpatientWorkflowStage(caseDetail, centerDraft, ambientFieldProvenance),
    [ambientFieldProvenance, caseDetail, centerDraft],
  )

  const postReportNextActions = useMemo(
    () => buildOutpatientStageNextActions(caseDetail, centerDraft, ambientFieldProvenance, zh),
    [ambientFieldProvenance, caseDetail, centerDraft, zh],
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
    const pendingCount = rows.filter(
      r => r.reconciled.status === 'pending'
        && !(r.item.domain === 'investigation' && r.item.actionable === false),
    ).length
    const serverPendingCount = rows.filter(
      r => r.item.source !== 'cds'
        && r.reconciled.status === 'pending'
        && !(r.item.domain === 'investigation' && r.item.actionable === false),
    ).length
    const canAutoAccept = caseDetail !== undefined
      && caseDetail.encounter.status === 'in-progress'
      && caseDetail.status !== 'awaiting-doctor'
    const existingPrescriptionTrack: 'hospital' | 'reference' | undefined =
      centerDraft?.prescriptionItems?.[0]?.sourceTrack
      ?? (caseDetail?.medicationConclusion?.draft?.items[0] !== undefined
        ? (caseDetail.medicationConclusion.draft.items[0].referenceProduct !== undefined ? 'reference' : 'hospital')
        : undefined)
    return {
      rows,
      pendingCount,
      serverPendingCount,
      postReportNextActions,
      canAutoAccept,
      existingPrescriptionTrack,
      caseDetail,
      workflowStage,
    }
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
    workflowStage,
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

/**
 * Selects newly arrived safe suggestions eligible for automatic staging into center drafts
 * (matching ambient EMR auto-drafting): skips safety-blocked, human-edit-conflicted, track-conflicted,
 * unactionable, previously undone/manually resolved (`autoApplied === false`), already auto-accepted,
 * and already-live ambient/CDS pack items.
 */
export function selectAutoAcceptableSuggestions(
  rows: readonly UnifiedSuggestionRow[],
  alreadyAutoAccepted?: Readonly<Record<string, boolean>>,
  existingPrescriptionTrack?: 'hospital' | 'reference',
): UnifiedSuggestionRow[] {
  const selected: UnifiedSuggestionRow[] = []
  let activePrescriptionTrack = existingPrescriptionTrack

  for (const row of rows) {
    if (!isSafeToBatchAccept(row)) continue
    // Respect explicit clinician undo (`status === 'pending' && autoApplied === false`).
    // If server already recorded `status === 'accepted'` (including legacy records where `autoApplied`
    // was set to `false`) while browser-local center draft is missing (e.g. reload or new tab),
    // automatically re-stage into the center workspace so items never degrade back to unapplied.
    if (row.item.status !== 'accepted' && row.item.autoApplied === false) continue
    if (alreadyAutoAccepted?.[row.item.id] === true) continue
    if (row.item.id.startsWith('ambient-prov:')) continue

    if (row.item.domain === 'prescription') {
      const suggestionTrack = row.item.sourceTrack
        ?? (row.item.referenceProduct !== undefined ? 'reference' : 'hospital')
      if (activePrescriptionTrack !== undefined && activePrescriptionTrack !== suggestionTrack) {
        continue
      }
      activePrescriptionTrack = suggestionTrack
    }

    selected.push(row)
  }

  return selected
}

export interface ClinicalSuggestionsPaneProps {
  readonly activeCaseId: string | null
  readonly activeMilestone?: ActiveAmbientMilestoneInfo | null | undefined
  readonly activeActivityLabel?: string | null | undefined
  readonly caseDetail?: DoctorCaseDetail | undefined
  readonly workflowStage?: OutpatientWorkflowStage | undefined
  readonly clinicalOverview?: ClinicalOverview | null | undefined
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
  activeMilestone = null,
  activeActivityLabel = null,
  caseDetail,
  workflowStage,
  clinicalOverview,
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
  const [dockCollapsed, setDockCollapsed] = useState(false)
  const [manualOverviewOpenByScope, setManualOverviewOpenByScope] = useState<
    Record<string, Partial<Record<OverviewCardKey, boolean>>>
  >({})
  const [expandedGroupsByCase, setExpandedGroupsByCase] = useState<
    Record<string, Partial<Record<ClinicalSuggestionDomain, boolean>>>
  >({})
  const [conflictModal, setConflictModal] = useState<{
    suggestion: Extract<ClinicalSuggestionItem, { domain: 'record' }>
    currentValue: string
  } | null>(null)
  const [blockerModal, setBlockerModal] = useState<ClinicalSuggestionItem | null>(null)
  const [undoConfirmModal, setUndoConfirmModal] = useState<ClinicalSuggestionItem | null>(null)

  const centerDraft = useClinicalSuggestionsBridgeStore(
    state => (activeCaseId !== null ? state.centerDraftByCaseId[activeCaseId] : undefined),
  )
  const autoAcceptedIds = useClinicalSuggestionsBridgeStore(
    state => (activeCaseId !== null ? state.autoAcceptedIdsByCaseId[activeCaseId] : undefined),
  )

  const effectiveStage = useMemo(
    () => workflowStage ?? deriveOutpatientWorkflowStage(caseDetail, centerDraft),
    [caseDetail, centerDraft, workflowStage],
  )
  const returnedSummaries = useMemo(
    () => extractReturnedInvestigationSummaries(caseDetail, zh),
    [caseDetail, zh],
  )
  const liveOverview = useMemo(
    () => deriveLiveClinicalOverview({
      caseDetail,
      centerDraft,
      stage: effectiveStage,
      rows,
      specialtyContext,
      aiOverview: clinicalOverview,
      returnedSummaries,
      zh,
    }),
    [caseDetail, centerDraft, clinicalOverview, effectiveStage, returnedSummaries, rows, specialtyContext, zh],
  )

  const overviewScopeKey = `${activeCaseId ?? '__none__'}:${effectiveStage}`
  const overviewOpenMap: Readonly<Record<OverviewCardKey, boolean>> = useMemo(() => {
    const overrides = manualOverviewOpenByScope[overviewScopeKey] ?? {}
    return {
      keyInfo: overrides.keyInfo ?? liveOverview.defaultOpen.keyInfo,
      diagnosis: overrides.diagnosis ?? liveOverview.defaultOpen.diagnosis,
      workup: overrides.workup ?? liveOverview.defaultOpen.workup,
      treatment: overrides.treatment ?? liveOverview.defaultOpen.treatment,
    }
  }, [liveOverview.defaultOpen, manualOverviewOpenByScope, overviewScopeKey])

  const allOverviewCardsOpen = overviewOpenMap.keyInfo
    && overviewOpenMap.diagnosis
    && overviewOpenMap.workup
    && overviewOpenMap.treatment

  const toggleOverviewCard = (key: OverviewCardKey) => {
    setManualOverviewOpenByScope(prev => ({
      ...prev,
      [overviewScopeKey]: {
        ...prev[overviewScopeKey],
        [key]: !overviewOpenMap[key],
      },
    }))
  }

  const toggleAllOverviewCards = () => {
    const next = !allOverviewCardsOpen
    setManualOverviewOpenByScope(prev => ({
      ...prev,
      [overviewScopeKey]: {
        keyInfo: next,
        diagnosis: next,
        workup: next,
        treatment: next,
      },
    }))
  }

  const caseGroupKey = activeCaseId ?? '__none__'
  const expandedGroups = expandedGroupsByCase[caseGroupKey] ?? {}

  const setGroupOpen = (domain: ClinicalSuggestionDomain, open: boolean) => {
    setExpandedGroupsByCase(prev => ({
      ...prev,
      [caseGroupKey]: {
        ...prev[caseGroupKey],
        [domain]: open,
      },
    }))
  }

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
    const seenIds = new Set<string>()
    const seenLabels = new Set<string>()
    const hasStageActions = postReportNextActions.length > 0
    const merged: AmbientSuggestedAction[] = []
    for (const action of postReportNextActions) {
      const labelKey = normalizeActionLabel(action.label)
      if (seenIds.has(action.id) || (labelKey.length > 0 && seenLabels.has(labelKey))) continue
      seenIds.add(action.id)
      if (labelKey.length > 0) seenLabels.add(labelKey)
      merged.push(action)
    }
    for (const action of ambientSuggestedActions) {
      // Deterministic 8-stage workflow engine owns stage-progression buttons;
      // prevent ambient AI from emitting duplicate or out-of-stage `assistant-action` chips.
      if (hasStageActions && action.kind === 'assistant-action') continue
      const labelKey = normalizeActionLabel(action.label)
      if (seenIds.has(action.id) || (labelKey.length > 0 && seenLabels.has(labelKey))) continue
      seenIds.add(action.id)
      if (labelKey.length > 0) seenLabels.add(labelKey)
      merged.push(action)
    }
    return merged
  }, [ambientSuggestedActions, postReportNextActions])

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
    const isNoMedicationDraftOnly = item.domain === 'prescription'
      && centerDraft?.prescriptionMode === 'no-medication'
      && caseDetail?.medicationConclusion?.noMedication === undefined
      && !(caseDetail?.medicationConclusion?.prescription !== undefined
        && caseDetail.medicationConclusion.prescription.status !== 'withdrawn')
    if (reconciled.trackConflictReason !== undefined && !isNoMedicationDraftOnly) {
      const isConclusionLocked = reconciled.trackConflictReason.includes('正式处方')
        || reconciled.trackConflictReason.includes('无需用药')
      toast.add({
        type: 'warning',
        title: isConclusionLocked
          ? (zh ? '本次就诊用药结论已生效' : 'Medication conclusion already finalized')
          : (zh ? '处方轨道冲突' : 'Prescription track conflict'),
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
    if (item.id.startsWith('cds:') && item.autoApplied === true) {
      const bridge = useClinicalSuggestionsBridgeStore.getState()
      bridge.setReverted(activeCaseId, item.id, false)
      bridge.setOptimisticStatus(activeCaseId, item.id, 'accepted')
      toast.add({
        type: 'success',
        title: zh ? `已复原「${item.title}」` : `Restored "${item.title}"`,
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
    bridge.markAutoAccepted(activeCaseId, [item.id])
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

  const renderCard = (row: UnifiedSuggestionRow) => {
    const { item, reconciled } = row
    const status = reconciled.status
    const isExpanded = Boolean(expandedEvidence[item.id])
    const hasEvidence = Boolean(item.rationale || item.evidence || item.guidelineRef)

    const isUnavailableInvestigation = item.domain === 'investigation' && item.actionable === false
    const statusBadge = (() => {
      if (status === 'pending') {
        if (item.safetyBlocker !== undefined) {
          return <Badge variant="destructive">{zh ? '安全拦截' : 'Blocked'}</Badge>
        }
        if (isUnavailableInvestigation) {
          return <Badge variant="warning">{zh ? '本院目录暂不可开' : 'Not in catalog'}</Badge>
        }
        if (reconciled.humanEditConflict) {
          return <Badge variant="warning">{zh ? '手改冲突' : 'Edit conflict'}</Badge>
        }
        if (reconciled.trackConflictReason !== undefined) {
          const isNoMedDraft = reconciled.trackConflictReason.includes('无需用药草稿')
          return (
            <Badge variant="warning">
              {isNoMedDraft
                ? (zh ? '无需用药草稿' : 'No-med draft')
                : (zh ? '轨道冲突' : 'Track conflict')}
            </Badge>
          )
        }
        return <Badge variant="info">{zh ? '待写入草稿' : 'Ready to stage'}</Badge>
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
            {item.autoApplied || autoAcceptedIds?.[item.id]
              ? (zh ? '已自动写入草稿' : 'Auto-drafted')
              : (zh ? '已采纳 · 草稿中' : 'In draft')}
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
          'flex flex-col gap-2 rounded-lg border border-border bg-card p-3 text-[13px] transition-colors',
          cardAccentClass,
        )}
        data-suggestion-domain={item.domain}
        data-suggestion-status={status}
        data-testid={`clinical-suggestion-card-${item.id}`}
        key={item.id}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 text-sm font-semibold leading-snug text-foreground">
            {item.title}
          </div>
          <div className="shrink-0">{statusBadge}</div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Badge className="px-2 py-0.5 text-xs" variant="secondary">
            {item.domain === 'investigation' ? subKindLabel(item.subKind, zh) : domainLabel(item.domain, zh)}
          </Badge>
          <Badge
            className="px-2 py-0.5 text-xs"
            variant={item.source === 'cds' ? 'warning' : 'outline'}
          >
            {item.sourceLabel}
          </Badge>
        </div>

        {/* Structured preview */}
        <div className="rounded-md border border-border/80 bg-muted/40 px-2.5 py-2 text-[13px] leading-relaxed text-foreground/90">
          {item.domain === 'record' ? (
            <div className="line-clamp-4 whitespace-pre-wrap">{item.proposedValue}</div>
          ) : item.domain === 'diagnosis' ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {item.code ? <span className="font-mono text-xs text-muted-foreground">{item.code}</span> : null}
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
                <div className="font-mono text-xs text-muted-foreground tabular-nums">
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
                <div className="text-xs text-muted-foreground">{zh ? '嘱托：' : 'Note: '}{item.instructions}</div>
              ) : null}
            </div>
          )}
        </div>

        {/* Safety blockers & conflict alerts */}
        {item.safetyBlocker !== undefined ? (
          <div className="flex items-start gap-1.5 rounded-md border border-destructive/35 bg-destructive/10 px-2.5 py-2 text-[13px] leading-relaxed text-destructive">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{item.safetyBlocker}</span>
          </div>
        ) : reconciled.humanEditConflict ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[13px] leading-relaxed text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>
              {zh
                ? '中间病历该字段您已有手改，点击「采纳」可选择追加或覆盖（绝不静默覆盖）。'
                : 'Manual edit detected in this EMR field; accept lets you choose append or replace.'}
            </span>
          </div>
        ) : reconciled.trackConflictReason !== undefined ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[13px] leading-relaxed text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{reconciled.trackConflictReason}</span>
          </div>
        ) : item.domain === 'investigation' && item.actionable === false && item.unavailableReason ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[13px] leading-relaxed text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{item.unavailableReason}</span>
          </div>
        ) : isUnhydratedReferencePrescription(item) ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[13px] leading-relaxed text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>
              {zh
                ? '该历史建议缺少国家参考目录校验快照，暂不可直接开具，请忽略并重新生成本院药房处方建议。'
                : 'Legacy suggestion missing verified reference catalog metadata; dismiss and regenerate.'}
            </span>
          </div>
        ) : item.safetyWarning !== undefined ? (
          <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[13px] leading-relaxed text-warning">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{item.safetyWarning}</span>
          </div>
        ) : null}

        {/* Collapsible evidence */}
        {isExpanded && hasEvidence ? (
          <div className="space-y-1 rounded-r-md border-l-2 border-info/50 bg-muted/30 px-2.5 py-2 text-[13px] leading-relaxed text-muted-foreground">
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
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={() => setExpandedEvidence(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
                size="xs"
                type="button"
                variant="ghost"
              >
                <BookOpenIcon aria-hidden="true" className="size-3.5" />
                {isExpanded ? (zh ? '收起依据' : 'Hide') : (zh ? '依据' : 'Why')}
              </Button>
            ) : null}
            {status === 'pending' ? (
              <Button
                className="h-7 px-2 text-xs text-muted-foreground"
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
                  className="h-7 px-2.5 text-xs"
                  data-testid={`suggestion-dismiss-${item.id}`}
                  onClick={() => handleDismiss(row)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '忽略' : 'Dismiss'}
                </Button>
                {isUnavailableInvestigation ? (
                  <Button
                    className="h-7 gap-1 px-2.5 text-xs"
                    data-testid={`suggestion-locate-${item.id}`}
                    onClick={() => handleLocate(item)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {zh ? '去目录手动选' : 'Pick in catalog'}
                    <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                  </Button>
                ) : (
                  <Button
                    className="h-7 gap-1 px-2.5 text-xs"
                    data-testid={`suggestion-accept-${item.id}`}
                    onClick={() => handleAccept(row)}
                    size="xs"
                    type="button"
                    variant={item.safetyBlocker !== undefined ? 'outline' : 'default'}
                  >
                    <CheckIcon aria-hidden="true" className="size-3.5" />
                    {item.safetyBlocker !== undefined ? (zh ? '查看拦截' : 'Review') : (zh ? '写入草稿' : 'Stage draft')}
                  </Button>
                )}
              </>
            ) : status === 'accepted' || status === 'modified' ? (
              <>
                <Button
                  className="h-7 gap-1 px-2.5 text-xs"
                  data-testid={`suggestion-undo-${item.id}`}
                  onClick={() => handleUndo(row)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <Undo2Icon aria-hidden="true" className="size-3.5" />
                  {zh ? '撤销' : 'Undo'}
                </Button>
                <Button
                  className="h-7 gap-1 border-info/40 bg-info/10 px-2.5 text-xs text-info hover:bg-info/15 hover:text-info"
                  data-testid={`suggestion-locate-${item.id}`}
                  onClick={() => handleLocate(item)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {zh ? '去核对' : 'Inspect'}
                  <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                </Button>
              </>
            ) : status === 'reverted' ? (
              <>
                <Button
                  className="h-7 px-2.5 text-xs"
                  data-testid={`suggestion-dismiss-${item.id}`}
                  onClick={() => handleDismiss(row)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '忽略' : 'Dismiss'}
                </Button>
                <Button
                  className="h-7 gap-1 border-info/40 bg-info/10 px-2.5 text-xs text-info hover:bg-info/15 hover:text-info"
                  data-testid={`suggestion-restore-${item.id}`}
                  onClick={() => handleRestoreReverted(row)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                  {zh ? '复原' : 'Restore'}
                </Button>
              </>
            ) : status === 'committed' ? (
              <Button
                className="h-7 gap-1 px-2.5 text-xs text-muted-foreground"
                onClick={() => handleLocate(item)}
                size="xs"
                type="button"
                variant="ghost"
              >
                {zh ? '查看正式记录' : 'View record'}
                <ArrowRightIcon aria-hidden="true" className="size-3.5" />
              </Button>
            ) : (
              <Button
                className="h-7 gap-1 px-2.5 text-xs"
                data-testid={`suggestion-restore-${item.id}`}
                onClick={() => handleRestore(row)}
                size="xs"
                type="button"
                variant="outline"
              >
                <RotateCcwIcon aria-hidden="true" className="size-3.5" />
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
    { key: 'diagnosis', label: zh ? '诊断' : 'Dx' },
    { key: 'investigation', label: zh ? '检验检查' : 'Orders' },
    { key: 'prescription', label: zh ? '处方' : 'Rx' },
    { key: 'record', label: zh ? '病历' : 'EMR' },
  ]

  const primaryPack = specialtyContext.summary.activePills[0]
  const allActiveRowsCount = rows.filter(
    r => r.reconciled.status === 'pending'
      || r.reconciled.status === 'accepted'
      || r.reconciled.status === 'modified'
      || r.reconciled.status === 'reverted',
  ).length
  const visibleDomains = filter === 'all' ? DOMAIN_ORDER : [filter]
  const primaryDockAction = combinedNextActions.find(a => a.kind === 'inspect-record') ?? combinedNextActions[0]
  const workingDockPhrases = useMemo<readonly string[]>(() => {
    if (activeMilestone === null) {
      return zh
        ? [
            '正在梳理当前病历与问诊要点…',
            '正在对照专病路径与安全红线…',
            '正在检索本院可开立诊疗目录…',
            '正在刷新总览并同步中间草稿…',
          ]
        : [
            'Reviewing current EMR & consultation notes…',
            'Checking specialty pathway & safety rules…',
            'Searching hospital orderable catalog…',
            'Refreshing overview & staging center drafts…',
          ]
    }
    if (!zh) {
      return [
        `${activeMilestone.labelZh} · reviewing clinical context…`,
        `${activeMilestone.labelZh} · checking catalog & safety rules…`,
        `${activeMilestone.labelZh} · staging next-step drafts…`,
      ]
    }
    switch (activeMilestone.kind) {
      case 'emr-signed':
        return [
          '已签署病历 · 梳理主诉与现病史要点…',
          '匹配 ICD-10 诊断目录与鉴别方向…',
          '准备初步诊断草稿待医生确认…',
          '同步刷新患者总体情况总览…',
        ]
      case 'diagnosis-confirmed':
        return [
          '已确认诊断 · 对照专病排雷清单…',
          '检索本院可开立检验与检查目录…',
          '核对项目计价与临床指征…',
          '写入中间「检验检查」待开清单…',
        ]
      case 'reports-acknowledged':
        return [
          '报告已阅 · 提炼检验检查异常指标…',
          '综合报告结论推演确诊主诊断…',
          '整理辅助检查与评估修订要点…',
          '同步更新中间诊断与病历草稿…',
        ]
      case 'diagnosis-updated':
        return [
          '已更新诊断 · 核对修订病历要素…',
          '结合最新诊断评估下一步诊疗…',
          '同步病历修订与后续草稿中…',
          '刷新患者总体情况与质控要点…',
        ]
      case 'emr-revised':
        return [
          '已更新病历 · 核查过敏史与安全红线…',
          '检索本院药房目录与整包装规格…',
          '匹配推荐剂量、频次与疗程…',
          '写入中间「处方」草稿待签发…',
        ]
      case 'prescription-finalized':
        return [
          '已开具处方 · 核查完诊门禁项目…',
          '检查处置与随访记录完整性…',
          '整理用药宣教与复诊警示要点…',
          '刷新完诊就绪状态与总览…',
        ]
    }
  }, [activeMilestone, zh])

  const [workingPhraseIndex, setWorkingPhraseIndex] = useState(0)
  useEffect(() => {
    setWorkingPhraseIndex(0)
    if (!isRunning || workingDockPhrases.length <= 1 || typeof window === 'undefined') return
    const timer = window.setInterval(() => {
      setWorkingPhraseIndex(prev => (prev + 1) % workingDockPhrases.length)
    }, 2_600)
    return () => {
      window.clearInterval(timer)
    }
  }, [activeMilestone?.kind, isRunning, workingDockPhrases.length])

  const workingDockLabel = (activeActivityLabel && activeActivityLabel.trim().length > 0)
    ? activeActivityLabel
    : (workingDockPhrases[workingPhraseIndex % workingDockPhrases.length] ?? workingDockPhrases[0]!)

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="clinical-suggestions-pane">
      {/* Compact specialty status & guideline shortcut (only minimal top strip) */}
      {specialtyContext.enabled ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <StethoscopeIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            {primaryPack !== undefined ? (
              <Badge className="max-w-full truncate text-xs" variant={primaryPack.phase === 'active' ? 'success' : 'warning'}>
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
              className="h-7 shrink-0 gap-1 px-2 text-xs"
              onClick={onOpenGuidelineDrawer}
              size="xs"
              type="button"
              variant="ghost"
            >
              <BookOpenIcon aria-hidden="true" className="size-3.5" />
              {zh ? '指南原文' : 'Guidelines'}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Main Scrollable Stream: ① Patient Overview (Top) → ② Collapsed Drafts & Bottom Filter Chips */}
      <div className="cm-assistant-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
        {/* High-risk pending clinician approval cards directly actionable inside Smart Suggestions */}
        {pendingApprovals.length > 0 ? (
          <section className="flex flex-col gap-2" data-testid="suggestions-approvals-stack">
            <div className="flex items-center justify-between gap-2 px-0.5 text-[13px] font-semibold text-warning">
              <span className="flex items-center gap-1">
                <ShieldCheckIcon aria-hidden="true" className="size-4 shrink-0" />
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
          <div className="rounded-lg border border-dashed border-border p-4 text-center text-[13px] text-muted-foreground">
            {zh ? '请先在左侧选择一位接诊中患者，智能建议将自动绑定当前病例。' : 'Select an active patient to view clinical suggestions.'}
          </div>
        ) : (
          <>
            {/* ① Live Patient Clinical Overview (Top · 4 Collapsible Cards) */}
            <section
              aria-label={zh ? '患者总体情况实时总览' : 'Live patient clinical overview'}
              className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-muted/35 p-2.5"
              data-testid="clinical-overview-section"
            >
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {zh ? '患者总体情况' : 'Patient Overview'}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {liveOverview.liveMeta}
                  </span>
                </div>
                <Button
                  className="h-6 shrink-0 px-2 text-xs text-info hover:text-info"
                  data-testid="overview-toggle-all"
                  onClick={toggleAllOverviewCards}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {allOverviewCardsOpen ? (zh ? '全部收起' : 'Collapse all') : (zh ? '全部展开' : 'Expand all')}
                </Button>
              </div>

              {/* 1. 关键信息分析 */}
              <article
                className="overflow-hidden rounded-lg border border-border bg-card"
                data-testid="overview-card-keyInfo"
              >
                <Button
                  aria-expanded={overviewOpenMap.keyInfo}
                  className="h-auto w-full justify-between gap-2 rounded-none px-3.5 py-2.5 text-left font-semibold text-foreground hover:bg-muted/40"
                  data-testid="overview-toggle-keyInfo"
                  onClick={() => toggleOverviewCard('keyInfo')}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 text-sm">{zh ? '关键信息分析' : 'Key Clinical Info'}</span>
                    {!overviewOpenMap.keyInfo ? (
                      <span className="truncate text-xs font-normal text-muted-foreground">
                        {liveOverview.keyInfo.collapsedHint}
                      </span>
                    ) : null}
                  </span>
                  {overviewOpenMap.keyInfo
                    ? <ChevronUpIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    : <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
                </Button>
                {overviewOpenMap.keyInfo ? (
                  <div className="flex flex-col gap-2.5 border-t border-border/60 px-3.5 pt-2.5 pb-3 text-[13.5px] leading-relaxed text-foreground/90">
                    <p className="m-0">{liveOverview.keyInfo.summary}</p>
                    {liveOverview.keyInfo.missingInfo ? (
                      <div className="rounded-md border border-dashed border-border bg-muted/40 px-2.5 py-2 text-[13px] leading-relaxed text-muted-foreground">
                        {liveOverview.keyInfo.missingInfo}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </article>

              {/* 2. 临床诊断与鉴别 */}
              <article
                className="overflow-hidden rounded-lg border border-border bg-card"
                data-testid="overview-card-diagnosis"
              >
                <Button
                  aria-expanded={overviewOpenMap.diagnosis}
                  className="h-auto w-full justify-between gap-2 rounded-none px-3.5 py-2.5 text-left font-semibold text-foreground hover:bg-muted/40"
                  data-testid="overview-toggle-diagnosis"
                  onClick={() => toggleOverviewCard('diagnosis')}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 text-sm">{zh ? '临床诊断与鉴别' : 'Diagnosis & Differential'}</span>
                    {!overviewOpenMap.diagnosis ? (
                      <span className="truncate text-xs font-normal text-muted-foreground">
                        {liveOverview.diagnosis.collapsedHint}
                      </span>
                    ) : null}
                  </span>
                  {overviewOpenMap.diagnosis
                    ? <ChevronUpIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    : <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
                </Button>
                {overviewOpenMap.diagnosis ? (
                  <div className="flex flex-col gap-2.5 border-t border-border/60 px-3.5 pt-2.5 pb-3 text-[13.5px] leading-relaxed text-foreground/90">
                    <p className="m-0 text-muted-foreground">{liveOverview.diagnosis.intro}</p>
                    {liveOverview.diagnosis.items.map((dx, index) => (
                      <div
                        className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5"
                        key={`${dx.name}-${index}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-[13.5px] font-semibold text-foreground">
                            {dx.name}
                            {dx.code ? (
                              <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">
                                ({dx.code})
                              </span>
                            ) : null}
                          </span>
                          <Badge className="px-2 py-0.5 text-xs" variant={overviewToneBadgeVariant(dx.tone)}>
                            {dx.badge}
                          </Badge>
                        </div>
                        <p className="m-0 text-[13px] leading-relaxed text-foreground/85">{dx.rationale}</p>
                        {dx.missingEvidence ? (
                          <p className="m-0 text-[13px] leading-relaxed text-warning">
                            {dx.missingEvidence.startsWith('缺乏') || dx.missingEvidence.startsWith('待')
                              ? dx.missingEvidence
                              : `${zh ? '缺乏关键证据：' : 'Missing evidence: '}${dx.missingEvidence}`}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </article>

              {/* 3. 检查建议 */}
              <article
                className="overflow-hidden rounded-lg border border-border bg-card"
                data-testid="overview-card-workup"
              >
                <Button
                  aria-expanded={overviewOpenMap.workup}
                  className="h-auto w-full justify-between gap-2 rounded-none px-3.5 py-2.5 text-left font-semibold text-foreground hover:bg-muted/40"
                  data-testid="overview-toggle-workup"
                  onClick={() => toggleOverviewCard('workup')}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 text-sm">{zh ? '检查建议' : 'Workup Recommendations'}</span>
                    {!overviewOpenMap.workup ? (
                      <span className="truncate text-xs font-normal text-muted-foreground">
                        {liveOverview.workup.collapsedHint}
                      </span>
                    ) : null}
                  </span>
                  {overviewOpenMap.workup
                    ? <ChevronUpIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    : <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
                </Button>
                {overviewOpenMap.workup ? (
                  <div className="flex flex-col gap-2.5 border-t border-border/60 px-3.5 pt-2.5 pb-3 text-[13.5px] leading-relaxed text-foreground/90">
                    <div className="font-semibold text-foreground">{liveOverview.workup.goal}</div>
                    <p className="m-0 text-[13px] text-muted-foreground">{liveOverview.workup.strategy}</p>
                    {liveOverview.workup.items.map((item, index) => (
                      <div
                        className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5"
                        key={`${item.name}-${index}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-[13.5px] font-semibold text-foreground">{item.name}</span>
                          <Badge className="px-2 py-0.5 text-xs" variant={overviewToneBadgeVariant(item.tone)}>
                            {item.status}
                          </Badge>
                        </div>
                        <p className="m-0 text-[13px] leading-relaxed text-foreground/85">{item.description}</p>
                      </div>
                    ))}
                  </div>
                ) : null}
              </article>

              {/* 4. 治疗与处方建议 */}
              <article
                className="overflow-hidden rounded-lg border border-border bg-card"
                data-testid="overview-card-treatment"
              >
                <Button
                  aria-expanded={overviewOpenMap.treatment}
                  className="h-auto w-full justify-between gap-2 rounded-none px-3.5 py-2.5 text-left font-semibold text-foreground hover:bg-muted/40"
                  data-testid="overview-toggle-treatment"
                  onClick={() => toggleOverviewCard('treatment')}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 text-sm">{zh ? '治疗与处方建议' : 'Treatment & Prescription'}</span>
                    {!overviewOpenMap.treatment ? (
                      <span className="truncate text-xs font-normal text-muted-foreground">
                        {liveOverview.treatment.collapsedHint}
                      </span>
                    ) : null}
                  </span>
                  {overviewOpenMap.treatment
                    ? <ChevronUpIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    : <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
                </Button>
                {overviewOpenMap.treatment ? (
                  <div className="flex flex-col gap-2.5 border-t border-border/60 px-3.5 pt-2.5 pb-3 text-[13.5px] leading-relaxed text-foreground/90">
                    <div className="font-semibold text-foreground">{liveOverview.treatment.goal}</div>
                    <p className="m-0 text-[13px] text-muted-foreground">{liveOverview.treatment.strategy}</p>
                    {liveOverview.treatment.items.map((item, index) => (
                      <div
                        className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5"
                        key={`${item.name}-${index}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-[13.5px] font-semibold text-foreground">{item.name}</span>
                          <Badge className="px-2 py-0.5 text-xs" variant={overviewToneBadgeVariant(item.tone)}>
                            {item.status}
                          </Badge>
                        </div>
                        <p className="m-0 text-[13px] leading-relaxed text-foreground/85">{item.description}</p>
                      </div>
                    ))}
                  </div>
                ) : null}
              </article>
            </section>

            {/* ② Bottom Drafts & Records Section (Default Collapsed · EMR Pinned Last · Filter Chips Moved Here) */}
            <section
              aria-label={zh ? '已写入草稿与记录明细' : 'Written drafts and suggestion details'}
              className="flex flex-col gap-2.5 pt-1"
              data-testid="clinical-drafts-section"
            >
              <div className="flex items-center justify-between gap-2 px-0.5 text-[13px] font-semibold text-muted-foreground">
                <span>
                  {zh ? '已写入草稿 / 记录明细' : 'Written Drafts & Suggestions'}
                  {allActiveRowsCount > 0 ? `（${allActiveRowsCount}）` : ''}
                </span>
                <span className="text-xs font-normal">
                  {zh ? '默认折叠 · 病历置底' : 'Collapsed · EMR last'}
                </span>
              </div>

              {/* Domain Filter Chips moved down here */}
              <div
                aria-label={zh ? '按临床域筛选智能建议' : 'Filter suggestions by clinical domain'}
                className="flex flex-wrap gap-1.5"
                role="group"
              >
                {filterChips.map((chip) => {
                  const count = rows.filter(
                    r => (r.reconciled.status === 'pending'
                      || r.reconciled.status === 'accepted'
                      || r.reconciled.status === 'modified'
                      || r.reconciled.status === 'reverted')
                    && (chip.key === 'all' || r.item.domain === chip.key),
                  ).length
                  const active = filter === chip.key
                  return (
                    <Button
                      aria-pressed={active}
                      className={cn(
                        'h-7 gap-1 rounded-full px-3 text-[13px]',
                        active
                          ? 'border-info/50 bg-info/10 text-info hover:bg-info/15 hover:text-info'
                          : 'text-muted-foreground',
                      )}
                      data-testid={`suggestions-filter-${chip.key}`}
                      key={chip.key}
                      onClick={() => {
                        setFilter(chip.key)
                        if (chip.key !== 'all') {
                          setGroupOpen(chip.key, true)
                        }
                      }}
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

              {/* Accordion groups in order: diagnosis -> investigation -> prescription -> record (bottom) */}
              {activeRows.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-3 py-3 text-center text-[13px] text-muted-foreground">
                  {filter === 'all'
                    ? (zh ? '当前暂无写入草稿或待审建议条目，可点击底部操作台生成或推进。' : 'No staged drafts or pending suggestions yet.')
                    : (zh ? `当前「${domainLabel(filter, true)}」分类暂无待核对草稿条目。` : `No active items in ${domainLabel(filter, false)}.`)}
                </div>
              ) : (
                visibleDomains.map((domain) => {
                  const group = activeRows.filter(r => r.item.domain === domain)
                  if (group.length === 0) return null
                  const blockerCount = group.filter(
                    r => r.item.safetyBlocker !== undefined && r.reconciled.status === 'pending',
                  ).length
                  const conflictCount = group.filter(
                    r => r.reconciled.humanEditConflict && r.reconciled.status === 'pending',
                  ).length
                  const unhydratedCount = group.filter(
                    r => isUnhydratedReferencePrescription(r.item) && r.reconciled.status === 'pending',
                  ).length
                  const unavailableCount = group.filter(
                    r => r.item.domain === 'investigation'
                      && r.item.actionable === false
                      && r.reconciled.status === 'pending',
                  ).length
                  const hasAlert = blockerCount > 0 || conflictCount > 0 || unhydratedCount > 0
                  const pendingInGroup = group.filter(r => r.reconciled.status === 'pending').length
                  const draftCount = group.filter(
                    r => r.reconciled.status === 'accepted' || r.reconciled.status === 'modified',
                  ).length
                  const revertedCount = group.filter(r => r.reconciled.status === 'reverted').length
                  const isOpen = expandedGroups[domain] !== undefined
                    ? expandedGroups[domain]
                    : (hasAlert || filter === domain)

                  const groupBadge = blockerCount > 0
                    ? <Badge className="px-2 py-0.5 text-xs" variant="destructive">{zh ? `安全拦截 ${blockerCount}` : `Blocked ${blockerCount}`}</Badge>
                    : conflictCount > 0
                      ? <Badge className="px-2 py-0.5 text-xs" variant="warning">{zh ? `手改冲突 ${conflictCount}` : `Conflict ${conflictCount}`}</Badge>
                      : unhydratedCount > 0
                        ? <Badge className="px-2 py-0.5 text-xs" variant="warning">{zh ? `需核对 ${unhydratedCount}` : `Review ${unhydratedCount}`}</Badge>
                        : draftCount > 0
                          ? <Badge className="px-2 py-0.5 text-xs" variant="success">{zh ? `已入草稿 ${draftCount}` : `Draft ${draftCount}`}</Badge>
                          : unavailableCount > 0 && unavailableCount === pendingInGroup
                            ? <Badge className="px-2 py-0.5 text-xs" variant="warning">{zh ? `目录暂不可开 ${unavailableCount}` : `Unavailable ${unavailableCount}`}</Badge>
                            : pendingInGroup > 0
                              ? <Badge className="px-2 py-0.5 text-xs" variant="info">{zh ? `待写入草稿 ${pendingInGroup}` : `Staging ${pendingInGroup}`}</Badge>
                              : <Badge className="px-2 py-0.5 text-xs" variant="secondary">{zh ? `已撤销 ${revertedCount}` : `Reverted ${revertedCount}`}</Badge>

                  return (
                    <section
                      className={cn(
                        'overflow-hidden rounded-lg border bg-card',
                        blockerCount > 0
                          ? 'border-destructive/45'
                          : conflictCount > 0
                            ? 'border-warning/50'
                            : 'border-border',
                      )}
                      data-group-open={isOpen ? 'true' : 'false'}
                      data-testid={`draft-group-${domain}`}
                      key={domain}
                    >
                      <Button
                        aria-expanded={isOpen}
                        className="h-auto w-full justify-between gap-2 rounded-none px-3 py-2.5 text-left text-[13.5px] font-semibold text-foreground hover:bg-muted/40"
                        data-testid={`draft-group-toggle-${domain}`}
                        onClick={() => setGroupOpen(domain, !isOpen)}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          {isOpen
                            ? <ChevronUpIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                            : <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
                          <span className="truncate">{domainLabel(domain, zh)}（{group.length}）</span>
                        </span>
                        <span className="shrink-0">{groupBadge}</span>
                      </Button>
                      {isOpen ? (
                        <div className="flex flex-col gap-2.5 border-t border-border/70 bg-muted/20 p-2.5">
                          {group.map(renderCard)}
                        </div>
                      ) : null}
                    </section>
                  )
                })
              )}

              {/* Settled / Dismissed drawer */}
              {settledRows.length > 0 ? (
                <div className="border-t border-border pt-2">
                  <Button
                    aria-expanded={showSettled}
                    className="h-8 w-full justify-between px-2.5 text-[13px] text-muted-foreground"
                    data-testid="suggestions-settled-toggle"
                    onClick={() => setShowSettled(prev => !prev)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    <span>{zh ? `已生效 / 已忽略（${settledRows.length}）` : `Committed / Dismissed (${settledRows.length})`}</span>
                    {showSettled ? <ChevronUpIcon aria-hidden="true" className="size-4" /> : <ChevronDownIcon aria-hidden="true" className="size-4" />}
                  </Button>
                  {showSettled ? (
                    <div className="mt-2 flex flex-col gap-2">
                      {settledRows.map(renderCard)}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          </>
        )}
      </div>

      {/* ③ Sticky Bottom Action Dock (0-scroll access to Generate + Next Actions · Collapsible to 1 line) */}
      {activeCaseId !== null ? (
        <div
          className="cm-suggestions-dock flex shrink-0 flex-col gap-2 border-t border-border bg-card px-3 py-2.5"
          data-dock-collapsed={dockCollapsed ? 'true' : 'false'}
          data-testid="suggestions-action-dock"
        >
          {dockCollapsed ? (
            <div className="flex items-center gap-1.5">
              {!isRunning && primaryDockAction !== undefined ? (
                <Button
                  className="h-8 min-w-0 flex-1 justify-center gap-1.5 border-info/40 bg-info/10 px-3 text-[13px] font-medium text-info hover:bg-info/15 hover:text-info"
                  data-testid={`ambient-action-${primaryDockAction.id}`}
                  disabled={isRunning && primaryDockAction.kind !== 'inspect-record'}
                  onClick={() => onAmbientAction(primaryDockAction)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <span className="truncate">{primaryDockAction.label}</span>
                  {primaryDockAction.kind === 'inspect-record' ? (
                    <ArrowRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  ) : null}
                </Button>
              ) : (
                <Button
                  className="cm-agent-action-btn h-8 min-w-0 flex-1 justify-center gap-1.5 text-[13px] font-medium"
                  data-milestone-kind={isRunning && activeMilestone !== null ? activeMilestone.kind : undefined}
                  data-testid="suggestions-generate-cta"
                  data-working={isRunning ? 'true' : 'false'}
                  disabled={isRunning}
                  onClick={onAskAssistantForSuggestions}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {isRunning ? (
                    <>
                      <span aria-hidden="true" className="cm-agent-working-bars shrink-0">
                        <span className="cm-agent-working-bar" />
                        <span className="cm-agent-working-bar" />
                        <span className="cm-agent-working-bar" />
                      </span>
                      <span className="cm-agent-working-label truncate" key={workingDockLabel}>
                        {workingDockLabel}
                      </span>
                    </>
                  ) : (
                    <>
                      <SparklesIcon aria-hidden="true" className="size-4 text-info" />
                      <span className="truncate">{zh ? '生成智能建议' : 'Generate suggestions'}</span>
                    </>
                  )}
                </Button>
              )}
              <Button
                aria-expanded={false}
                className="h-8 shrink-0 gap-1 px-2.5 text-xs text-muted-foreground"
                data-testid="suggestions-dock-toggle"
                onClick={() => setDockCollapsed(false)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <span>{zh ? '展开操作台' : 'Expand'}</span>
                <ChevronUpIcon aria-hidden="true" className="size-4" />
              </Button>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-1.5">
                <Button
                  className="cm-agent-action-btn h-9 min-w-0 flex-1 justify-center gap-2 text-[13px] font-medium"
                  data-milestone-kind={isRunning && activeMilestone !== null ? activeMilestone.kind : undefined}
                  data-testid="suggestions-generate-cta"
                  data-working={isRunning ? 'true' : 'false'}
                  disabled={isRunning}
                  onClick={onAskAssistantForSuggestions}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {isRunning ? (
                    <>
                      <span aria-hidden="true" className="cm-agent-working-bars shrink-0">
                        <span className="cm-agent-working-bar" />
                        <span className="cm-agent-working-bar" />
                        <span className="cm-agent-working-bar" />
                      </span>
                      <span className="cm-agent-working-label truncate" key={workingDockLabel}>{workingDockLabel}</span>
                    </>
                  ) : (
                    <>
                      <SparklesIcon aria-hidden="true" className="size-4 shrink-0 text-info" />
                      <span className="truncate">{zh ? '按当前阶段生成智能建议' : 'Generate stage suggestions'}</span>
                    </>
                  )}
                </Button>
                <Button
                  aria-expanded={true}
                  className="h-9 shrink-0 gap-0.5 px-2.5 text-xs text-muted-foreground"
                  data-testid="suggestions-dock-toggle"
                  onClick={() => setDockCollapsed(true)}
                  size="xs"
                  title={zh ? '收起底部操作台以获得更大总览阅读区' : 'Collapse action dock'}
                  type="button"
                  variant="ghost"
                >
                  <span>{zh ? '收起' : 'Hide'}</span>
                  <ChevronDownIcon aria-hidden="true" className="size-4" />
                </Button>
              </div>
              {combinedNextActions.length > 0 ? (
                <AmbientSuggestionChips
                  actions={combinedNextActions}
                  disabled={isRunning}
                  onSelect={onAmbientAction}
                  variant="dock"
                  zh={zh}
                />
              ) : null}
            </>
          )}
        </div>
      ) : null}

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
