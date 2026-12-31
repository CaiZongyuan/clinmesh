import {
  diagnosisGroupItemSchema,
  diagnosisSetGroupPayloadSchema,
  type ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import type {
  ClinicalPromptRuleOutItem,
  OutpatientAdviceCandidate,
  OutpatientAdviceRevision,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  ClinicalCatalog,
  ClinicalDocumentContent,
  DoctorCaseDetail,
  EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { isActiveOutpatientPrescription } from '@clinmesh/core/medication-safety'
import { diagnosisRoleLabel, diagnosisStatusLabel, hasAdoptedGroupContent } from '../clinical-proposal/index.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { reportRecords, reportResultHighlights, reportStatus, type ReportRecord } from '../../shell/outpatient-report-records.ts'

/** 右栏的五行，按诊疗先后排列；没有内容的行不出现。 */
export type AdviceRowKey = 'report' | 'ask' | 'diagnosis' | 'workup' | 'treatment'

export type OutpatientAdviceStage =
  | 'initial-interview'
  | 'sign-first-emr'
  | 'preliminary-diagnosis'
  | 'order-investigations'
  | 'awaiting-reports'
  | 'confirm-diagnosis'
  | 'revise-emr'
  | 'treatment-plan'
  | 'complete-encounter'

export interface AdviceStageNextAction {
  readonly id: string
  readonly label: string
  readonly target: 'record' | 'diagnosis' | 'laboratory' | 'prescription' | 'consultation' | 'completion'
}

export interface AdviceOverviewDiagnosisEntry {
  readonly id: string
  readonly code: string
  readonly display: string
  readonly roleLabel: string
  readonly statusLabel: string
  readonly note?: string | undefined
  readonly rationale?: string | undefined
  readonly missingEvidence?: string | undefined
}

export interface AdviceOverviewDiagnosisAssessmentItem {
  readonly id: string
  readonly candidateId?: string | undefined
  readonly code?: string | undefined
  readonly label: string
  readonly rationale?: string | undefined
  readonly missingEvidence?: string | undefined
}

export interface AdviceOverviewCandidateAnnotation {
  readonly rationale?: string | undefined
  readonly missingEvidence?: string | undefined
}

export interface AdviceOverviewOrderedWorkupEntry {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly purpose?: string | undefined
}

/** 专病包排危清单里仍缺的检查；只由规则结果与本次申请计算，不经模型。 */
export interface AdviceRuleOutGap {
  readonly id: string
  readonly label: string
  readonly state: 'missing' | 'repeat'
  readonly note: string
  readonly catalogItemId?: string | undefined
  /** 可直接加入待签的检验行；功能检查或目录无对应项目时为空，改去检验页选择。 */
  readonly laboratory?: { readonly catalogItemId: string; readonly indicationCode: string } | undefined
}

export interface AdviceOverviewEvidenceEntry {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly unit?: string | undefined
  readonly abnormal?: boolean | undefined
  readonly comparisonSummary?: string | undefined
  readonly sourceLabel?: string | undefined
}

export interface AdviceOverviewMedicationEntry {
  readonly id: string
  readonly display: string
  readonly detail: string
  readonly prescriptionBadge?: string | undefined
}

export interface OutpatientAdviceOverviewModel {
  readonly stage: OutpatientAdviceStage
  readonly stageMeta: string
  readonly nextAction?: AdviceStageNextAction | undefined
  readonly keyInfo: {
    readonly deterministicSummary: string
    readonly judgment?: string | undefined
    readonly questions: readonly string[]
    readonly missing: readonly string[]
  }
  readonly diagnosis: {
    readonly hint: string
    readonly status: string
    readonly rationale?: string | undefined
    readonly missingEvidence?: string | undefined
    readonly supersededNote?: string | undefined
    readonly keyEvidence: readonly AdviceOverviewEvidenceEntry[]
    readonly confirmedEntries: readonly AdviceOverviewDiagnosisEntry[]
    readonly draftEntries: readonly AdviceOverviewDiagnosisEntry[]
    readonly assessmentItems: readonly AdviceOverviewDiagnosisAssessmentItem[]
    readonly candidateAnnotations: Readonly<Record<string, AdviceOverviewCandidateAnnotation>>
  }
  readonly workup: {
    readonly hint: string
    readonly status: string
    readonly goal?: string | undefined
    readonly gaps: readonly AdviceRuleOutGap[]
    readonly suggestionCount: number
    readonly orderedPending: readonly AdviceOverviewOrderedWorkupEntry[]
    /** 报告条目里看不到的依据：外院采信所见、与上次的对比，以及报告未列出的异常。 */
    readonly evidenceHighlights: readonly AdviceOverviewEvidenceEntry[]
    readonly abnormalValues: readonly string[]
    readonly reportCount: number
    readonly unreadReportCount: number
    readonly reportHint: string
  }
  readonly treatment: {
    readonly status: string
    readonly strategy?: string | undefined
    readonly attentionNote?: string | undefined
    readonly admissionAssessmentHint?: string | undefined
    readonly medicationNotes: readonly string[]
    readonly allergyLabels: readonly string[]
    readonly issuedMedications: readonly AdviceOverviewMedicationEntry[]
    readonly hasNoMedication: boolean
  }
}

function normalizeDiagnosisText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, '')
}

function computeAgeYears(birthDate: string | undefined, referenceIso?: string): number | null {
  if (!birthDate) return null
  const parsed = Date.parse(birthDate)
  if (!Number.isFinite(parsed)) return null
  const birth = new Date(parsed)
  const refTime = referenceIso ? Date.parse(referenceIso) : Number.NaN
  const now = Number.isFinite(refTime) ? new Date(refTime) : new Date()
  let age = now.getUTCFullYear() - birth.getUTCFullYear()
  const monthDiff = now.getUTCMonth() - birth.getUTCMonth()
  if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < birth.getUTCDate())) {
    age -= 1
  }
  return age >= 0 && age <= 130 ? age : null
}

function formatVitalsSnippet(detail: DoctorCaseDetail, zh: boolean): string | null {
  const vitals = detail.presentation?.vitalSigns
  if (vitals === undefined) return null
  const parts: string[] = []
  if (vitals.bloodPressure !== undefined) {
    parts.push(`BP ${vitals.bloodPressure.systolicMmHg}/${vitals.bloodPressure.diastolicMmHg} mmHg`)
  }
  parts.push(zh ? `P ${vitals.pulseBpm} 次/分` : `HR ${vitals.pulseBpm} bpm`)
  parts.push(`SpO₂ ${vitals.oxygenSaturationPct}%`)
  if (vitals.temperatureC >= 37.3 || vitals.temperatureC <= 35.5) {
    parts.push(`T ${vitals.temperatureC}℃`)
  }
  return parts.join('，')
}

function readLatestNoteField(
  detail: DoctorCaseDetail | undefined,
  workingDocument: ClinicalDocumentContent | undefined,
  field: keyof ClinicalDocumentContent,
): string {
  const fromWorking = workingDocument?.[field]
  if (typeof fromWorking === 'string' && fromWorking.trim().length > 0) return fromWorking.trim()
  const fromDraft = detail?.clinicalDocument?.draft?.[field]
  if (typeof fromDraft === 'string' && fromDraft.trim().length > 0) return fromDraft.trim()
  const latestSigned = (detail?.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
  const fromSigned = latestSigned?.content[field]
  if (typeof fromSigned === 'string' && fromSigned.trim().length > 0) return fromSigned.trim()
  return ''
}

/** 放射与病理报告没有结构化的异常标记，收起时直接给出诊断意见。 */
function reportImpression(report: NonNullable<ReportRecord['request']['report']>): string | undefined {
  return 'impression' in report ? report.impression : 'diagnosis' in report ? report.diagnosis : undefined
}

/** 报告条目已显示的文字，用来避免把同一结果再列一遍。 */
function reportTexts(report: NonNullable<ReportRecord['request']['report']>): string[] {
  if ('impression' in report) return [report.impression]
  if ('diagnosis' in report) return [report.diagnosis]
  return [report.conclusion, ...('specimenId' in report ? reportResultHighlights(report.results).shown.flatMap(item =>
    [item.display, 'unit' in item ? `${item.value} ${item.unit.display}` : ''].filter(Boolean)) : [])]
}

/** 比较两段结果文字时忽略首尾空白与句末标点。 */
export function normalizeResultText(text: string): string {
  return text.trim().replace(/[。；;，,.\s]+$/u, '')
}

/** 去掉摘要里只复述报告结果的句子；含判断的句子原样保留，全部去掉时返回 undefined。 */
function dropReportedResults(summary: string, reported: readonly string[]): string | undefined {
  const tokens = [...new Set(reported.flatMap(text => text.split(/[；;。]/u)).map(text => text.trim()).filter(Boolean))]
    .toSorted((left, right) => right.length - left.length)
  const kept = (summary.match(/[^；;。]+[；;。]*/gu) ?? []).filter(clause => {
    const rest = tokens.reduce((text, token) => text.replaceAll(token, ''), clause)
    return rest === clause || rest.replace(/正常|异常|结果|提示|[为是示]/gu, '').replace(/[\p{P}\p{S}\s]/gu, '') !== ''
  }).join('').trim()
  return kept.replace(/[；;]+$/u, '。') || undefined
}

function deriveStage(
  detail: DoctorCaseDetail | undefined,
  workingDocument: ClinicalDocumentContent | undefined,
  changeset: ClinicalChangesetView | null | undefined,
  reportCount: number,
  orderedPendingCount: number,
): OutpatientAdviceStage {
  if (detail === undefined || detail.encounter.status !== 'in-progress') {
    return 'initial-interview'
  }
  const signedDocs = detail.clinicalDocument?.signed ?? []
  const hasSignedFirst = signedDocs.length >= 1
  const hasSignedSecond = signedDocs.length >= 2 || signedDocs.some(doc => doc.revisionNumber >= 2)
  const hasNoteContent = readLatestNoteField(detail, workingDocument, 'chiefComplaint').length > 0
    || readLatestNoteField(detail, workingDocument, 'historyOfPresentIllness').length > 0
    || (changeset?.groups.some(group => group.groupKind === 'clinical-note' && group.status === 'draft' && hasAdoptedGroupContent('clinical-note', group.payload)) ?? false)

  if (!hasSignedFirst) {
    const turnCount = detail.consultation?.turns.length ?? 0
    return hasNoteContent || turnCount > 0 ? 'sign-first-emr' : 'initial-interview'
  }

  const confirmedEntries = detail.diagnosis?.confirmation?.entries ?? []
  if (confirmedEntries.length === 0) {
    return 'preliminary-diagnosis'
  }

  const hasConfirmedPrimary = confirmedEntries.some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )
  if (reportCount > 0 && !hasConfirmedPrimary) {
    return 'confirm-diagnosis'
  }
  if (!hasConfirmedPrimary) {
    return orderedPendingCount > 0 ? 'awaiting-reports' : 'order-investigations'
  }
  if (reportCount > 0 && !hasSignedSecond) {
    return 'revise-emr'
  }

  const activePrescriptions = (detail.medicationConclusion?.prescriptions ?? []).filter(isActiveOutpatientPrescription)
  const hasActiveRx = activePrescriptions.length > 0
  const hasNoMed = Boolean(detail.medicationConclusion?.noMedication && !detail.medicationConclusion.noMedication.withdrawal)
  if (!hasActiveRx && !hasNoMed) {
    return 'treatment-plan'
  }

  return 'complete-encounter'
}

function stageMetaLabel(
  stage: OutpatientAdviceStage,
  reportCount: number,
  unreadReportCount: number,
  staged: StagedDrafts,
  gapCount: number,
  zh: boolean,
): string {
  switch (stage) {
    case 'initial-interview':
      return zh ? '首诊问诊中' : 'Initial interview'
    case 'sign-first-emr':
      return zh ? '待签首版病历' : 'Sign 1st EMR'
    case 'preliminary-diagnosis':
      return staged.diagnosis
        ? (zh ? '初步诊断待签' : 'Diagnosis pending sign-off')
        : (zh ? '待录初步诊断' : 'v1 signed · Record Dx')
    case 'order-investigations':
      return staged.investigation
        ? (zh ? '检查待签' : 'Orders pending sign-off')
        : (zh ? '初诊已录 · 待开检查' : 'Prelim Dx · Order workup')
    case 'awaiting-reports':
      return zh ? '检查已开 · 等报告' : 'Orders placed · Awaiting reports'
    case 'confirm-diagnosis':
      return zh
        ? unreadReportCount > 0
          ? `${reportCount} 份报告已回 · ${unreadReportCount} 份待看`
          : gapCount > 0 ? '报告已看 · 待补排危检查' : '报告已看 · 待确证主诊断'
        : `${reportCount} report(s) returned`
    case 'revise-emr':
      return zh ? '主诊断已确诊 · 待签修订病历' : 'Dx confirmed · Revise EMR'
    case 'treatment-plan':
      return zh ? '主诊断已确诊 · 待定用药' : 'Dx confirmed · Treatment plan'
    case 'complete-encounter':
      return zh ? '诊疗已齐备 · 待完诊' : 'Ready to complete'
  }
}

export function isInvestigationOptionAdded(
  item: Pick<OutpatientAdviceCandidate, 'options'>,
  detail: DoctorCaseDetail | undefined,
  changeset: ClinicalChangesetView | null | undefined,
): { readonly ordered: boolean; readonly manuallyAdded: boolean } {
  const ordered = Boolean(item.options?.some(option => option.kind === 'laboratory'
    ? detail?.laboratoryRequests?.requests.some(request => request.status !== 'cancelled' && request.catalogItemId === option.catalogItemId)
    : detail?.examinationRequests?.requests.some(request => request.status !== 'cancelled' && request.service.id === option.serviceId)))
  const manuallyAdded = Boolean(item.options?.some(option => changeset?.groups.some(entry =>
    entry.groupKind === 'investigation-batch' && entry.status === 'draft' && entry.investigationKind === option.kind
    && Array.isArray(entry.payload.items) && entry.payload.items.some(row => option.kind === 'laboratory'
      ? row?.catalogItemId === option.catalogItemId : row?.serviceId === option.serviceId))))
  return { ordered, manuallyAdded }
}

/** 同一诊断已签且候选没有给出新结论（确诊或排除）时，不再重复列出。 */
export function isDiagnosisAlreadySigned(
  item: Pick<OutpatientAdviceCandidate, 'kind' | 'draftId'>,
  detail: DoctorCaseDetail | undefined,
  changeset: ClinicalChangesetView | null | undefined,
): boolean {
  if (item.kind !== 'differential' || !item.draftId) return false
  const value = changeset?.groups.flatMap(group => group.agentDrafts).find(draft => draft.draftId === item.draftId)?.value
  const suggested = diagnosisGroupItemSchema.safeParse(value).data
  const signed = suggested && detail?.diagnosis?.confirmation?.entries.find(entry => entry.catalogItemId === suggested.catalogItemId)
  if (!signed || (suggested.role === 'primary' && signed.role !== 'primary')) return false
  const next = suggested.verificationStatus ?? 'provisional'
  return next === signed.verificationStatus || (signed.verificationStatus !== 'refuted' && next !== 'confirmed' && next !== 'refuted')
}

interface StagedDrafts {
  readonly diagnosis: boolean
  readonly investigation: boolean
  readonly prescription: boolean
}

/** 已加入、尚未签批的内容；有它时下一步是去签批，而不是再去录入或开具。 */
function deriveStagedDrafts(changeset: ClinicalChangesetView | null | undefined): StagedDrafts {
  const has = (...kinds: string[]) => (changeset?.groups ?? []).some(group => group.status === 'draft' && kinds.includes(group.groupKind)
    && (group.groupKind === 'medication-conclusion'
      ? group.payload.decision === 'no-medication'
      : Array.isArray(group.payload.items) && group.payload.items.length > 0))
  return {
    diagnosis: has('diagnosis-set'),
    investigation: has('investigation-batch'),
    prescription: has('prescription-sheet', 'medication-conclusion'),
  }
}

function deriveRuleOutGaps(
  items: readonly ClinicalPromptRuleOutItem[],
  detail: DoctorCaseDetail | undefined,
  changeset: ClinicalChangesetView | null | undefined,
  zh: boolean,
): AdviceRuleOutGap[] {
  const awaiting = new Set<string>()
  for (const request of detail?.laboratoryRequests?.requests ?? []) {
    if (request.status !== 'cancelled' && !request.report && request.catalogItemId) awaiting.add(request.catalogItemId)
  }
  for (const request of detail?.examinationRequests?.requests ?? []) {
    if (request.status !== 'cancelled' && !request.report) awaiting.add(request.service.id)
  }
  for (const group of changeset?.groups ?? []) {
    if (group.status !== 'draft' || group.groupKind !== 'investigation-batch' || !Array.isArray(group.payload.items)) continue
    for (const row of group.payload.items) {
      const id = row?.catalogItemId ?? row?.serviceId
      if (typeof id === 'string') awaiting.add(id)
    }
  }
  return items.flatMap(item => {
    if (item.status === 'resulted' || item.dismissal || (item.catalogItemId && awaiting.has(item.catalogItemId))) return []
    const result = item.latestResult
    const required = result?.requiredCount ?? 1
    // 次数已够但结果异常：再开一次并不能排除，交由报告与诊断行处理。
    if (result && result.count >= required) return []
    // 有申请却没有结果，也不在本次待回报里（如服务端事实先到）：不催促重复开立。
    if (!result && item.status === 'ordered') return []
    const indicationCode = item.allowedIndicationCodes?.includes('clinical-evaluation') ? 'clinical-evaluation' : item.allowedIndicationCodes?.[0]
    return [{
      id: item.id,
      label: item.labelZh.replace(/（[^（）]*）$/u, ''),
      state: result ? 'repeat' as const : 'missing' as const,
      note: result
        ? (zh ? `至少查 ${required} 次，已查 ${result.count} 次` : `${result.count} of ${required} done`)
        : (zh ? '还没开' : 'Not ordered'),
      ...(item.catalogItemId ? { catalogItemId: item.catalogItemId } : {}),
      ...(item.catalogItemKind === 'laboratory' && item.catalogItemId && indicationCode
        ? { laboratory: { catalogItemId: item.catalogItemId, indicationCode } }
        : {}),
    }]
  })
}

/** 从排危提醒原文取出要排除的急症名称；识别不出时原样返回，由界面截断。 */
export function ruleOutHeadline(label: string): string {
  return /[:：]\s*([^:：，。；]+、[^:：，。；]+)/u.exec(label)?.[1]?.trim() ?? label
}

function deriveNextAction(
  stage: OutpatientAdviceStage,
  detail: DoctorCaseDetail | undefined,
  completion: EncounterCompletionPreview | undefined,
  unreadReportCount: number,
  staged: StagedDrafts,
  gapCount: number,
  zh: boolean,
): AdviceStageNextAction | undefined {
  if (detail === undefined || detail.encounter.status !== 'in-progress') return undefined
  switch (stage) {
    case 'initial-interview':
      return { id: 'next-consult', label: zh ? '继续问诊' : 'Continue interview', target: 'consultation' }
    case 'sign-first-emr':
      return { id: 'next-sign-emr', label: zh ? '去核对并签署病历' : 'Review & sign EMR', target: 'record' }
    case 'preliminary-diagnosis':
      return staged.diagnosis
        ? { id: 'next-dx-sign', label: zh ? '去核对并签批诊断' : 'Review & sign diagnosis', target: 'diagnosis' }
        : { id: 'next-dx', label: zh ? '去录入初步诊断' : 'Record preliminary Dx', target: 'diagnosis' }
    case 'order-investigations':
      return staged.investigation
        ? { id: 'next-lab-sign', label: zh ? '去核对并签批检查' : 'Review & sign orders', target: 'laboratory' }
        : { id: 'next-lab', label: zh ? '去开检查' : 'Order investigations', target: 'laboratory' }
    case 'awaiting-reports':
      return staged.investigation
        ? { id: 'next-lab-sign', label: zh ? '去核对并签批检查' : 'Review & sign orders', target: 'laboratory' }
        : { id: 'next-lab-progress', label: zh ? '查看检查进度' : 'View pending orders', target: 'laboratory' }
    case 'confirm-diagnosis':
      if (unreadReportCount > 0) return { id: 'next-lab-read', label: zh ? '去阅读报告' : 'Read reports', target: 'laboratory' }
      if (staged.investigation) return { id: 'next-lab-sign', label: zh ? '去核对并签批检查' : 'Review & sign orders', target: 'laboratory' }
      if (gapCount > 0) return { id: 'next-lab-gap', label: zh ? '去补齐排危检查' : 'Complete rule-out tests', target: 'laboratory' }
      return staged.diagnosis
        ? { id: 'next-dx-sign', label: zh ? '去核对并签批诊断' : 'Review & sign diagnosis', target: 'diagnosis' }
        : { id: 'next-dx-confirm', label: zh ? '去确证主诊断' : 'Confirm primary Dx', target: 'diagnosis' }
    case 'revise-emr':
      return { id: 'next-revise-emr', label: zh ? '去修订并签署病历' : 'Sign EMR revision', target: 'record' }
    case 'treatment-plan':
      return staged.prescription
        ? { id: 'next-rx-sign', label: zh ? '去核对并签批用药' : 'Review & sign medication', target: 'prescription' }
        : { id: 'next-rx', label: zh ? '去定用药结论' : 'Finalize medication', target: 'prescription' }
    case 'complete-encounter': {
      const done = completion?.items.filter(item => item.status === 'complete').length
      const total = completion?.items.length
      const suffix = done !== undefined && total !== undefined ? ` ${done}/${total}` : ''
      return { id: 'next-complete', label: zh ? `去完诊核对${suffix}` : `Review visit${suffix}`, target: 'completion' }
    }
  }
}

export interface DeriveOutpatientAdviceOverviewInput {
  readonly detail: DoctorCaseDetail | undefined
  readonly catalog?: ClinicalCatalog | undefined
  readonly workingDocument?: ClinicalDocumentContent | undefined
  readonly changeset?: ClinicalChangesetView | null | undefined
  readonly completion?: EncounterCompletionPreview | undefined
  readonly revision?: OutpatientAdviceRevision | undefined
  readonly hasActiveSpecialtyPack: boolean
  readonly differentialCandidates: readonly OutpatientAdviceCandidate[]
  readonly investigationCandidates: readonly OutpatientAdviceCandidate[]
  readonly managementCandidates: readonly OutpatientAdviceCandidate[]
  readonly ruleOutItems?: readonly ClinicalPromptRuleOutItem[] | undefined
  readonly locale: WorkspaceLocale
}

/**
 * 纯前端右栏分行投影模型（零隐藏 Case Truth、严禁中西医标注）：
 * 以确定性实时 HIS 状态（`detail` / `changeset` / `workingDocument`）打底，
 * 叠加服务端版本化循证建议（`revision.general` / `candidates`）与专病包规则算出的排危清单，
 * 严守普通号未启用专病包不输出诊断与处置的合规红线。
 */
export function deriveOutpatientAdviceOverview(
  input: DeriveOutpatientAdviceOverviewInput,
): OutpatientAdviceOverviewModel {
  const {
    detail,
    catalog,
    workingDocument,
    changeset,
    completion,
    revision,
    hasActiveSpecialtyPack,
    differentialCandidates,
    investigationCandidates,
    managementCandidates,
    ruleOutItems = [],
    locale,
  } = input
  const zh = locale === 'zh-CN'

  // Reports & pending ordered workup
  const localReports = detail
    ? reportRecords(detail, locale).flatMap(record => {
        const status = reportStatus(record, detail)
        return record.request.report && status ? [{ status, texts: reportTexts(record.request.report), impression: reportImpression(record.request.report) }] : []
      })
    : []
  const reportCount = localReports.length
  const unreadReportCount = localReports.filter(item => item.status === '待查看').length

  const orderedPending: AdviceOverviewOrderedWorkupEntry[] = []
  if (detail) {
    for (const req of detail.laboratoryRequests?.requests ?? []) {
      if (req.status !== 'cancelled' && !req.report) {
        orderedPending.push({
          id: `lab:${req.id}`,
          name: req.laboratoryService?.nameZh ?? req.referenceConcept?.display ?? req.catalogItemId ?? (zh ? '检验项目' : 'Lab'),
          category: zh ? '检验' : 'Lab',
          ...(req.indicationCode ? { purpose: req.indicationCode } : {}),
        })
      }
    }
    for (const req of detail.examinationRequests?.requests ?? []) {
      if (req.status !== 'cancelled' && !req.report) {
        orderedPending.push({
          id: `exam:${req.id}`,
          name: req.service.name,
          category: zh ? '功能检查' : 'Exam',
          ...(req.indication ? { purpose: req.indication } : {}),
        })
      }
    }
    for (const req of detail.imagingRequests?.requests ?? []) {
      if (req.status !== 'cancelled' && !req.report) {
        orderedPending.push({
          id: `img:${req.id}`,
          name: req.service.name,
          category: zh ? '放射检查' : 'Imaging',
          ...(req.indication ? { purpose: req.indication } : {}),
        })
      }
    }
    for (const req of detail.pathologyRequests?.requests ?? []) {
      if (req.status !== 'cancelled' && !req.report) {
        orderedPending.push({
          id: `path:${req.id}`,
          name: req.service.name,
          category: zh ? '病理会诊' : 'Pathology',
          ...(req.purpose ? { purpose: req.purpose } : {}),
        })
      }
    }
  }

  const stage = deriveStage(detail, workingDocument, changeset, reportCount, orderedPending.length)
  const staged = deriveStagedDrafts(changeset)
  // 首轮检查由专病包候选承担；报告回来后才提示清单里仍缺的项目。
  const gaps = hasActiveSpecialtyPack && reportCount > 0 ? deriveRuleOutGaps(ruleOutItems, detail, changeset, zh) : []
  const stageMeta = stageMetaLabel(stage, reportCount, unreadReportCount, staged, gaps.length, zh)

  // 1. Key Info
  const deterministicParts: string[] = []
  if (detail) {
    const age = computeAgeYears(detail.patient.birthDate, revision?.recordedAt)
    const gender = detail.patient.gender === 'male'
      ? (zh ? '男' : 'Male')
      : detail.patient.gender === 'female'
        ? (zh ? '女' : 'Female')
        : ''
    const demo = [age !== null ? (zh ? `${age} 岁` : `${age}yo`) : '', gender].filter(Boolean).join(zh ? ' ' : ' ')
    const complaint = readLatestNoteField(detail, workingDocument, 'chiefComplaint')
      || detail.presentation?.chiefComplaint?.trim()
      || detail.triage?.chiefComplaint?.trim()
      || ''
    if (demo || complaint) {
      deterministicParts.push([demo, complaint].filter(Boolean).join(zh ? '，' : ', '))
    }
    const vitals = formatVitalsSnippet(detail, zh)
    if (vitals) deterministicParts.push(vitals)
    const allergies = (detail.allergies ?? []).map(item => item.display || item.code).filter(Boolean)
    if (allergies.length > 0) {
      deterministicParts.push(zh ? `过敏：${allergies.join('、')}` : `Allergies: ${allergies.join(', ')}`)
    }
    const signedCount = detail.clinicalDocument?.signed.length ?? 0
    if (signedCount > 0) {
      deterministicParts.push(zh ? `已签署第 ${signedCount} 版病历` : `Signed EMR v${signedCount}`)
    }
  }
  const deterministicSummary = deterministicParts.length > 0
    ? deterministicParts.join(zh ? '；' : '; ')
    : (zh ? '正在同步当前就诊临床事实与建议依据…' : 'Syncing clinical facts and advice…')
  const general = revision?.general
  const llmOverview = revision?.clinicalOverview
  const llmKeyInfo = llmOverview?.keyInfo
  // 前端兜底隔离：普通号未启用专病包时严禁消费或透出诊断、检查与治疗模型字段。
  const llmDiagnosis = hasActiveSpecialtyPack ? llmOverview?.diagnosis : undefined
  const llmWorkup = hasActiveSpecialtyPack ? llmOverview?.workup : undefined
  const llmTreatment = hasActiveSpecialtyPack ? llmOverview?.treatment : undefined

  const keyInfoSummary = llmKeyInfo?.summary ?? general?.judgment
  const keyInfoMissing = (llmKeyInfo?.infoGaps && llmKeyInfo.infoGaps.length > 0
    ? llmKeyInfo.infoGaps
    : general?.missing) ?? []
  // 2. Confirmed & Draft Diagnoses
  const llmDxItems = llmDiagnosis?.items ?? []
  const consumedDxItemIndexes = new Set<number>()
  const matchLlmDxItem = (code: string, display: string) => {
    const codeNorm = code.trim().toLowerCase()
    const displayNorm = normalizeDiagnosisText(display)
    for (let i = 0; i < llmDxItems.length; i++) {
      if (consumedDxItemIndexes.has(i)) continue
      const item = llmDxItems[i]!
      const itemCodeNorm = item.code?.trim().toLowerCase()
      const matched = (codeNorm.length > 0 && itemCodeNorm === codeNorm)
        || (displayNorm.length > 0 && normalizeDiagnosisText(item.label) === displayNorm)
      if (matched) {
        consumedDxItemIndexes.add(i)
        return item
      }
    }
    return undefined
  }

  const confirmedEntries: AdviceOverviewDiagnosisEntry[] = (detail?.diagnosis?.confirmation?.entries ?? []).map(entry => {
    const roleLabel = diagnosisRoleLabel(entry, zh)
    const statusLabel = diagnosisStatusLabel(locale, entry.verificationStatus)
    const matchedLlm = matchLlmDxItem(entry.code, entry.display)
    return {
      id: `${entry.catalogItemId}:${entry.role}`,
      code: entry.code,
      display: entry.display,
      roleLabel,
      statusLabel,
      ...(entry.note?.trim() ? { note: entry.note.trim() } : {}),
      ...(matchedLlm?.rationale ? { rationale: matchedLlm.rationale } : {}),
      ...(matchedLlm?.missingEvidence ? { missingEvidence: matchedLlm.missingEvidence } : {}),
    }
  })

  const openDxGroup = changeset?.groups.find(group => group.groupKind === 'diagnosis-set' && group.status === 'draft')
  const openDxItems = openDxGroup ? (diagnosisSetGroupPayloadSchema.safeParse(openDxGroup.payload).data?.items ?? []) : []
  const confirmedIds = new Set(confirmedEntries.map(entry => entry.id))
  const draftEntries: AdviceOverviewDiagnosisEntry[] = openDxItems
    .filter(item => !confirmedIds.has(`${item.catalogItemId}:${item.role}`))
    .map(item => {
      const cat = catalog?.diagnoses.find(d => d.id === item.catalogItemId)
      const prev = detail?.diagnosis?.confirmation?.entries.find(d => d.catalogItemId === item.catalogItemId)
      const verif = item.verificationStatus ?? 'provisional'
      const code = cat?.code ?? prev?.code ?? ''
      const display = cat ? (zh ? cat.nameZh : (cat.nameEn ?? cat.nameZh)) : (prev?.display ?? item.catalogItemId)
      const matchedLlm = matchLlmDxItem(code, display)
      return {
        id: `draft:${item.rowId}`,
        code,
        display,
        roleLabel: diagnosisRoleLabel(item, zh),
        statusLabel: `${diagnosisStatusLabel(locale, verif)}${zh ? ' · 待签' : ' · Draft'}`,
        ...(item.note?.trim() ? { note: item.note.trim() } : {}),
        ...(matchedLlm?.rationale ? { rationale: matchedLlm.rationale } : {}),
        ...(matchedLlm?.missingEvidence ? { missingEvidence: matchedLlm.missingEvidence } : {}),
      }
    })

  const candidateAnnotations: Record<string, AdviceOverviewCandidateAnnotation> = {}
  for (const cand of differentialCandidates) {
    const candLabelNorm = normalizeDiagnosisText(cand.label)
    const candLabelLower = cand.label.toLowerCase()
    for (let i = 0; i < llmDxItems.length; i++) {
      if (consumedDxItemIndexes.has(i)) continue
      const item = llmDxItems[i]!
      const itemCodeLower = item.code?.trim().toLowerCase()
      const itemLabelNorm = normalizeDiagnosisText(item.label)
      const matched = (item.candidateId !== undefined && item.candidateId === cand.id)
        || (itemCodeLower !== undefined && itemCodeLower.length > 0 && candLabelLower.includes(itemCodeLower))
        || (itemLabelNorm.length > 0 && candLabelNorm.includes(itemLabelNorm))
      if (matched) {
        consumedDxItemIndexes.add(i)
        if (item.rationale || item.missingEvidence) {
          candidateAnnotations[cand.id] = {
            ...(item.rationale ? { rationale: item.rationale } : {}),
            ...(item.missingEvidence ? { missingEvidence: item.missingEvidence } : {}),
          }
        }
        break
      }
    }
  }

  const assessmentItems: AdviceOverviewDiagnosisAssessmentItem[] = llmDxItems.flatMap((item, index) => {
    if (consumedDxItemIndexes.has(index)) return []
    const keySuffix = item.candidateId ?? item.code ?? normalizeDiagnosisText(item.label)
    return [{
      id: `llm-dx:${index}:${keySuffix}`,
      ...(item.candidateId ? { candidateId: item.candidateId } : {}),
      ...(item.code ? { code: item.code } : {}),
      label: item.label,
      ...(item.rationale ? { rationale: item.rationale } : {}),
      ...(item.missingEvidence ? { missingEvidence: item.missingEvidence } : {}),
    }]
  })

  const prevProvisionalPrimary = (detail?.diagnosis?.confirmation?.entries ?? []).find(
    entry => entry.role === 'primary' && entry.verificationStatus === 'provisional',
  )
  const draftConfirmedPrimary = openDxItems.find(
    item => item.role === 'primary' && item.verificationStatus === 'confirmed',
  )
  const supersededNote = prevProvisionalPrimary && draftConfirmedPrimary
    ? (zh
        ? `待签确诊主诊断将替代原初步诊断「${prevProvisionalPrimary.display}」`
        : `Pending confirmed primary Dx will supersede preliminary "${prevProvisionalPrimary.display}"`)
    : undefined

  const canShowDxGuidance = hasActiveSpecialtyPack || confirmedEntries.length > 0 || draftEntries.length > 0
  const dxRationale = canShowDxGuidance ? revision?.guidance?.rationale?.trim() || undefined : undefined
  const limitation = revision?.guidance?.limitation?.trim()
  // 与“还需问”里的缺失信息逐字相同时不重复。
  const dxMissingEvidence = canShowDxGuidance && limitation && normalizeResultText(limitation) !== normalizeResultText(keyInfoMissing.join('；')) ? limitation : undefined

  const dxFirst = confirmedEntries.find(entry => entry.roleLabel === (zh ? '主诊断' : 'Primary')) ?? confirmedEntries[0] ?? draftEntries[0]
  const dxSuggestions = hasActiveSpecialtyPack
    ? [...differentialCandidates.filter(item => !isDiagnosisAlreadySigned(item, detail, changeset)).map(item => item.label), ...assessmentItems.map(item => item.label)]
    : []
  const dxStatus = dxFirst?.statusLabel
    ?? (dxSuggestions.length > 0 ? (zh ? `待核实 ${dxSuggestions.length} 条` : `${dxSuggestions.length} to verify`) : (zh ? '未录入' : 'None recorded'))
  const dxOthers = Math.max(0, confirmedEntries.length + draftEntries.length - (dxFirst ? 1 : 0)) + dxSuggestions.length - (dxFirst || dxSuggestions.length === 0 ? 0 : 1)
  const dxName = dxFirst?.display ?? dxSuggestions[0]
  const dxHint = dxName
    ? `${dxName}${dxFirst ? ` · ${dxFirst.statusLabel}` : ''}${dxOthers > 0 ? (zh ? `，另 ${dxOthers} 条` : `, +${dxOthers}`) : ''}`
    : dxStatus

  // 3. Workup (exclude diagnosis facts & deduplicate unit when value already carries it)
  const evidenceEntries: (AdviceOverviewEvidenceEntry & { readonly external: boolean })[] = (revision?.evidence ?? [])
    .filter(item =>
      !item.sourceLabel?.includes('诊断')
      && !item.recordId.startsWith('Condition/')
      && !item.factId.includes(':Condition:'),
    )
    .map(item => {
      const valueTrim = item.value.trim()
      const unitTrim = item.unit?.trim()
      const dedupUnit = unitTrim && !valueTrim.toLowerCase().endsWith(unitTrim.toLowerCase())
        ? unitTrim
        : undefined
      return {
        id: `${item.factId}:${item.version}`,
        external: item.external,
        label: item.label,
        value: valueTrim,
        ...(dedupUnit ? { unit: dedupUnit } : {}),
        ...(item.abnormal !== undefined ? { abnormal: item.abnormal } : {}),
        ...(item.comparisonSummary ? { comparisonSummary: item.comparisonSummary } : {}),
        ...(item.sourceLabel ? { sourceLabel: item.sourceLabel } : {}),
      }
    })
  const reportedTexts = localReports.flatMap(item => item.texts)
  const evidenceHighlights: AdviceOverviewEvidenceEntry[] = evidenceEntries
    .filter(item => item.external || reportCount === 0 || item.comparisonSummary !== undefined
      || (item.abnormal === true && !reportedTexts.some(text => text === item.label
        || normalizeResultText(text) === normalizeResultText(item.unit ? `${item.value} ${item.unit}` : item.value))))
    .toSorted((left, right) => Number(right.abnormal === true) - Number(left.abnormal === true))
    .slice(0, 6)
    .map(({ external: _external, ...item }) => item)
  const summaryWithoutReportedResults = reportCount > 0 && keyInfoSummary !== undefined
    ? dropReportedResults(keyInfoSummary, [
        ...reportedTexts,
        ...evidenceEntries.filter(item => !item.external).flatMap(item => [item.label, item.value, item.unit ?? '']),
      ])
    : keyInfoSummary
  const abnormalEntries = evidenceEntries.filter(item => item.abnormal === true)
  const abnormalFindings = abnormalEntries.slice(0, 6).map(item => item.label)
  const impressions = localReports.flatMap(item => item.impression ? [item.impression] : [])
  const reportHint = unreadReportCount > 0
    ? (zh ? `${unreadReportCount} 份待看` : `${unreadReportCount} unread`)
    : [
        abnormalFindings.length > 0
          ? (zh ? `异常：${abnormalFindings.join('、')}` : `Abnormal: ${abnormalFindings.join(', ')}`)
          : (zh ? `${reportCount} 份已看` : `${reportCount} read`),
        ...impressions,
      ].join(' · ')
  const workupGoal = llmWorkup?.goal ?? llmWorkup?.strategy
  const openInvestigations = hasActiveSpecialtyPack
    ? investigationCandidates.filter(item => {
        const { ordered, manuallyAdded } = isInvestigationOptionAdded(item, detail, changeset)
        return !ordered && !manuallyAdded
      })
    : []
  const joinNames = (names: readonly string[]) => names.join(zh ? '、' : ', ')
  const workupStatus = gaps.length > 0
    ? (zh ? `还缺 ${gaps.length} 项` : `${gaps.length} missing`)
    : orderedPending.length > 0
      ? (zh ? `${orderedPending.length} 项等报告` : `${orderedPending.length} pending`)
      : openInvestigations.length > 0
        ? (zh ? `建议 ${openInvestigations.length} 项` : `${openInvestigations.length} suggested`)
        : staged.investigation
          ? (zh ? '待签' : 'Pending sign-off')
          : reportCount > 0 ? (zh ? `已回 ${reportCount} 项` : `${reportCount} resulted`) : (zh ? '未开' : 'None ordered')
  const workupHint = gaps.length > 0
    ? (zh ? `还缺：${joinNames(gaps.map(item => item.label))}` : `Missing: ${joinNames(gaps.map(item => item.label))}`)
    : orderedPending.length > 0
      ? (zh ? `${orderedPending.length} 项已开 · 等报告` : workupStatus)
      : openInvestigations.length > 0 ? joinNames(openInvestigations.map(item => item.label)) : workupStatus

  // 4. Treatment & Safety
  const allergyLabels = (detail?.allergies ?? []).map(item => item.display || item.code).filter(Boolean)
  const activePrescriptions = (detail?.medicationConclusion?.prescriptions ?? [])
    .filter(isActiveOutpatientPrescription)
    .toSorted((left, right) => {
      const leftTime = Date.parse(left.authoredAt)
      const rightTime = Date.parse(right.authoredAt)
      const timeDelta = (Number.isNaN(leftTime) ? 0 : leftTime) - (Number.isNaN(rightTime) ? 0 : rightTime)
      if (timeDelta !== 0) return timeDelta
      const seqDelta = (left.batchSequence ?? Number.MAX_SAFE_INTEGER) - (right.batchSequence ?? Number.MAX_SAFE_INTEGER)
      if (seqDelta !== 0) return seqDelta
      const numberDelta = left.number.localeCompare(right.number)
      return numberDelta !== 0 ? numberDelta : left.id.localeCompare(right.id)
    })
  const issuedMedications: AdviceOverviewMedicationEntry[] = activePrescriptions.flatMap((rx, rxIndex) => {
    const isExternal = rx.category === 'external'
    const sequencePart = activePrescriptions.length > 1 ? `Rp ${rxIndex + 1}` : undefined
    const badgeParts = [
      sequencePart,
      isExternal ? (zh ? '外延' : 'Ext') : (activePrescriptions.length > 1 ? (zh ? '本院' : 'Local') : undefined),
    ].filter(Boolean)
    const prescriptionBadge = badgeParts.length > 0 ? badgeParts.join(' · ') : undefined
    return rx.items.map((item, idx) => ({
      id: `${rx.id}:${item.catalogItemId}:${idx}`,
      display: item.display,
      detail: [item.doseText, item.frequencyCode, item.routeCode, item.courseDays ? `${item.courseDays}${zh ? '天' : 'd'}` : '']
        .filter(Boolean)
        .join(' · '),
      ...(prescriptionBadge !== undefined ? { prescriptionBadge } : {}),
    }))
  })
  const hasNoMedication = Boolean(detail?.medicationConclusion?.noMedication && !detail.medicationConclusion.noMedication.withdrawal)
  const treatmentStrategy = llmTreatment?.strategy ?? llmTreatment?.goal
  const medicationNotes = llmTreatment?.medicationNotes ?? []
  const attentionNote = hasActiveSpecialtyPack ? revision?.guidance?.attention?.trim() || undefined : undefined
  const acuity = detail?.triage?.acuityCode ?? ''
  const highAcuityTriage = /^(?:1|2|level-?[12]|I{1,2}级?|一级|二级|危重|急危)/iu.test(acuity.trim())
  const highRiskRuleOut = hasActiveSpecialtyPack && managementCandidates.some(item =>
    /急性心肌梗死|肺栓塞|主动脉夹层|危重|住院|收治/u.test(item.label),
  )
  const deterministicAdmissionAssessmentHint = (highAcuityTriage || highRiskRuleOut)
    ? (zh
        ? '高危/急危线索提示：若胸痛加重、血流动力学不稳或高危指标阳性，请及时评估急诊转运或开具住院证收治。'
        : 'High-risk alert: Evaluate urgent transfer or inpatient admission if unstable or high-risk markers turn positive.')
    : undefined
  const admissionAssessmentHint = llmTreatment?.dispositionAlert ?? deterministicAdmissionAssessmentHint

  const treatmentStatus = issuedMedications.length > 0
    ? (zh ? `${issuedMedications.length} 种已签发` : `${issuedMedications.length} issued`)
    : hasNoMedication
      ? (zh ? '已确认无需用药' : 'No medication confirmed')
      : staged.prescription ? (zh ? '用药待签' : 'Pending sign-off') : (zh ? '暂无用药' : 'No medication yet')

  return {
    stage,
    stageMeta,
    nextAction: deriveNextAction(stage, detail, completion, unreadReportCount, staged, gaps.length, zh),
    keyInfo: {
      deterministicSummary,
      judgment: summaryWithoutReportedResults,
      questions: general?.questions ?? [],
      missing: keyInfoMissing,
    },
    diagnosis: {
      hint: dxHint,
      status: dxStatus,
      ...(dxRationale ? { rationale: dxRationale } : {}),
      ...(dxMissingEvidence ? { missingEvidence: dxMissingEvidence } : {}),
      ...(supersededNote ? { supersededNote } : {}),
      keyEvidence: canShowDxGuidance
        ? abnormalEntries.slice(0, 3).map(({ external: _external, ...item }) => item)
        : [],
      confirmedEntries,
      draftEntries,
      assessmentItems,
      candidateAnnotations,
    },
    workup: {
      hint: workupHint,
      status: workupStatus,
      suggestionCount: openInvestigations.length,
      gaps,
      ...(workupGoal ? { goal: workupGoal } : {}),
      orderedPending,
      evidenceHighlights,
      abnormalValues: abnormalEntries.map(item => item.value),
      reportCount,
      unreadReportCount,
      reportHint,
    },
    treatment: {
      status: treatmentStatus,
      ...(treatmentStrategy ? { strategy: treatmentStrategy } : {}),
      ...(attentionNote ? { attentionNote } : {}),
      ...(admissionAssessmentHint ? { admissionAssessmentHint } : {}),
      medicationNotes,
      allergyLabels,
      issuedMedications,
      hasNoMedication,
    },
  }
}
