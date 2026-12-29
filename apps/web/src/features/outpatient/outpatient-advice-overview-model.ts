import {
  diagnosisSetGroupPayloadSchema,
  prescriptionSheetGroupPayloadSchema,
  type ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import type {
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
import { reportRecords, reportStatus } from '../../shell/outpatient-report-records.ts'

export type AdviceOverviewCardKey = 'keyInfo' | 'diagnosis' | 'workup' | 'treatment'

export type AdviceOverviewTone = 'secondary' | 'info' | 'success' | 'warning' | 'destructive'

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
  readonly kind: 'primary' | 'secondary'
}

export interface AdviceOverviewDiagnosisEntry {
  readonly id: string
  readonly code: string
  readonly display: string
  readonly roleLabel: string
  readonly statusLabel: string
  readonly tone: AdviceOverviewTone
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
  readonly defaultOpen: Readonly<Record<AdviceOverviewCardKey, boolean>>
  readonly workingPhrases: readonly string[]
  readonly nextActions: readonly AdviceStageNextAction[]
  readonly keyInfo: {
    readonly collapsedHint: string
    readonly deterministicSummary: string
    readonly judgment?: string | undefined
    readonly questions: readonly string[]
    readonly missing: readonly string[]
    readonly updated: boolean
  }
  readonly diagnosis: {
    readonly collapsedHint: string
    readonly intro?: string | undefined
    readonly rationale?: string | undefined
    readonly missingEvidence?: string | undefined
    readonly supersededNote?: string | undefined
    readonly keyEvidence: readonly AdviceOverviewEvidenceEntry[]
    readonly confirmedEntries: readonly AdviceOverviewDiagnosisEntry[]
    readonly draftEntries: readonly AdviceOverviewDiagnosisEntry[]
    readonly assessmentItems: readonly AdviceOverviewDiagnosisAssessmentItem[]
    readonly candidateAnnotations: Readonly<Record<string, AdviceOverviewCandidateAnnotation>>
    readonly updated: boolean
  }
  readonly workup: {
    readonly collapsedHint: string
    readonly goal?: string | undefined
    readonly strategy?: string | undefined
    readonly orderedPending: readonly AdviceOverviewOrderedWorkupEntry[]
    readonly evidenceHighlights: readonly AdviceOverviewEvidenceEntry[]
    readonly reportCount: number
    readonly unreadReportCount: number
    readonly updated: boolean
  }
  readonly treatment: {
    readonly collapsedHint: string
    readonly goal?: string | undefined
    readonly strategy?: string | undefined
    readonly attentionNote?: string | undefined
    readonly admissionAssessmentHint?: string | undefined
    readonly medicationNotes: readonly string[]
    readonly allergyLabels: readonly string[]
    readonly issuedMedications: readonly AdviceOverviewMedicationEntry[]
    readonly draftMedications: readonly AdviceOverviewMedicationEntry[]
    readonly hasNoMedication: boolean
    readonly updated: boolean
  }
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim().replace(/\s+/gu, ' ')
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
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
  zh: boolean,
): string {
  switch (stage) {
    case 'initial-interview':
      return zh ? '首诊问诊中' : 'Initial interview'
    case 'sign-first-emr':
      return zh ? '待核对并签署首版病历' : 'Sign 1st EMR'
    case 'preliminary-diagnosis':
      return zh ? '首版病历已签 · 待录初诊' : 'v1 signed · Record Dx'
    case 'order-investigations':
      return zh ? '初诊已录 · 待开检验检查' : 'Prelim Dx · Order workup'
    case 'awaiting-reports':
      return zh ? '检查已开 · 等待报告回报' : 'Orders placed · Awaiting reports'
    case 'confirm-diagnosis':
      return zh
        ? `${reportCount} 份报告已回报${unreadReportCount > 0 ? ` · ${unreadReportCount} 待查看` : ' · 待确证主诊断'}`
        : `${reportCount} report(s) returned`
    case 'revise-emr':
      return zh ? '主诊断已确诊 · 待签修订病历' : 'Dx confirmed · Revise EMR'
    case 'treatment-plan':
      return zh ? '主诊断已确诊 · 待定用药方案' : 'Dx confirmed · Treatment plan'
    case 'complete-encounter':
      return zh ? '诊疗闭环已齐备 · 待完诊' : 'Ready to complete'
  }
}

const WORKING_PHRASES_EN: readonly string[] = [
  'Checking latest consultation facts & record…',
  'Reviewing clinical pathway & safety rules…',
  'Verifying guideline passages & catalog options…',
  'Refreshing patient overview & draft suggestions…',
]
const WORKING_PHRASES_INTAKE_ZH: readonly string[] = [
  '正在核对问诊事实与病历主诉…',
  '正在梳理建议补问与缺失信息…',
  '正在对照专病触发线索与安全边界…',
]
const WORKING_PHRASES_WORKUP_ZH: readonly string[] = [
  '正在对照专病路径核对鉴别与排查项…',
  '正在核验本院可开立检验检查选项…',
  '正在刷新总体情况与单轨草稿建议…',
]
const WORKING_PHRASES_CONFIRM_ZH: readonly string[] = [
  '正在综合本院报告结论核对主诊断…',
  '正在核对辅助检查与病历修订要点…',
  '正在对照离线指南条款更新判断…',
]
const WORKING_PHRASES_PLAN_ZH: readonly string[] = [
  '正在核对过敏史与临床安全红线…',
  '正在对照指南核验处置与随访要点…',
  '正在刷新诊疗建议与完诊进度…',
]

function stageWorkingPhrases(stage: OutpatientAdviceStage, zh: boolean): readonly string[] {
  if (!zh) return WORKING_PHRASES_EN
  switch (stage) {
    case 'initial-interview':
    case 'sign-first-emr':
      return WORKING_PHRASES_INTAKE_ZH
    case 'preliminary-diagnosis':
    case 'order-investigations':
      return WORKING_PHRASES_WORKUP_ZH
    case 'confirm-diagnosis':
    case 'revise-emr':
      return WORKING_PHRASES_CONFIRM_ZH
    default:
      return WORKING_PHRASES_PLAN_ZH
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

function deriveNextActions(
  stage: OutpatientAdviceStage,
  detail: DoctorCaseDetail | undefined,
  completion: EncounterCompletionPreview | undefined,
  unreadReportCount: number,
  zh: boolean,
): AdviceStageNextAction[] {
  if (detail === undefined || detail.encounter.status !== 'in-progress') return []
  switch (stage) {
    case 'initial-interview':
      return [
        { id: 'next-consult', label: zh ? '展开诊室问诊继续追问' : 'Open consultation', target: 'consultation', kind: 'primary' },
        { id: 'next-record', label: zh ? '去病历页录入' : 'Go to EMR', target: 'record', kind: 'secondary' },
      ]
    case 'sign-first-emr':
      return [
        { id: 'next-sign-emr', label: zh ? '去病历页核对签署' : 'Review & sign EMR', target: 'record', kind: 'primary' },
        { id: 'next-consult', label: zh ? '继续询问患者' : 'Ask patient', target: 'consultation', kind: 'secondary' },
      ]
    case 'preliminary-diagnosis':
      return [
        { id: 'next-dx', label: zh ? '去诊断页录入初诊' : 'Record preliminary Dx', target: 'diagnosis', kind: 'primary' },
      ]
    case 'order-investigations':
      return [
        { id: 'next-lab', label: zh ? '去检验检查页开具' : 'Order investigations', target: 'laboratory', kind: 'primary' },
        { id: 'next-dx', label: zh ? '核对诊断' : 'Review diagnosis', target: 'diagnosis', kind: 'secondary' },
      ]
    case 'awaiting-reports':
      return [
        { id: 'next-lab', label: zh ? '查看已开申请进度' : 'View pending orders', target: 'laboratory', kind: 'secondary' },
      ]
    case 'confirm-diagnosis':
      return unreadReportCount > 0
        ? [
            { id: 'next-lab-read', label: zh ? `去检验页阅读报告（${unreadReportCount}）` : `Read reports (${unreadReportCount})`, target: 'laboratory', kind: 'primary' },
            { id: 'next-dx-confirm', label: zh ? '去诊断页确证主诊断' : 'Confirm primary Dx', target: 'diagnosis', kind: 'secondary' },
          ]
        : [
            { id: 'next-dx-confirm', label: zh ? '去诊断页确证主诊断' : 'Confirm primary Dx', target: 'diagnosis', kind: 'primary' },
            { id: 'next-revise-emr', label: zh ? '去病历页核对修订' : 'Revise EMR', target: 'record', kind: 'secondary' },
          ]
    case 'revise-emr':
      return [
        { id: 'next-revise-emr', label: zh ? '去病历页签署修订' : 'Sign EMR revision', target: 'record', kind: 'primary' },
        { id: 'next-rx', label: zh ? '去处方页准备方案' : 'Prepare prescription', target: 'prescription', kind: 'secondary' },
      ]
    case 'treatment-plan':
      return [
        { id: 'next-rx', label: zh ? '去处方页签发或定结论' : 'Finalize medication', target: 'prescription', kind: 'primary' },
      ]
    case 'complete-encounter': {
      const done = completion?.items.filter(item => item.status === 'complete').length
      const total = completion?.items.length
      const suffix = done !== undefined && total !== undefined ? ` ${done}/${total}` : ''
      return [
        { id: 'next-complete', label: zh ? `去完诊核对${suffix}` : `Review visit${suffix}`, target: 'completion', kind: 'primary' },
      ]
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
  readonly prescriptionDraftCount: number
  readonly locale: WorkspaceLocale
}

/**
 * 纯前端双轨临床总览投影模型（零隐藏 Case Truth、严禁中西医标注）：
 * 以确定性实时 HIS 状态（`detail` / `changeset` / `workingDocument`）打底，
 * 叠加服务端版本化循证建议（`revision.general` / `candidates` / `updatedSections`），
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
    prescriptionDraftCount,
    locale,
  } = input
  const zh = locale === 'zh-CN'

  // Reports & pending ordered workup
  const localReports = detail
    ? reportRecords(detail, locale).flatMap(record => {
        const status = reportStatus(record, detail)
        return record.request.report && status ? [{ title: record.title, status }] : []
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
  const stageMeta = stageMetaLabel(stage, reportCount, unreadReportCount, zh)
  const updatedSet = new Set(revision?.updatedSections ?? [])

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
  // 前端兜底隔离：普通号未启用专病包时严禁消费或透出诊断、检查与治疗四卡模型字段。
  const llmDiagnosis = hasActiveSpecialtyPack ? llmOverview?.diagnosis : undefined
  const llmWorkup = hasActiveSpecialtyPack ? llmOverview?.workup : undefined
  const llmTreatment = hasActiveSpecialtyPack ? llmOverview?.treatment : undefined

  const keyInfoSummary = llmKeyInfo?.summary ?? general?.judgment
  const keyInfoMissing = (llmKeyInfo?.infoGaps && llmKeyInfo.infoGaps.length > 0
    ? llmKeyInfo.infoGaps
    : general?.missing) ?? []
  const keyInfoCollapsedHint = truncateText(
    keyInfoSummary
    || readLatestNoteField(detail, workingDocument, 'chiefComplaint')
    || detail?.presentation?.chiefComplaint
    || deterministicSummary,
    24,
  )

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
    const tone: AdviceOverviewTone = entry.verificationStatus === 'refuted'
      ? 'secondary'
      : entry.verificationStatus === 'confirmed'
        ? 'success'
        : entry.role === 'primary'
          ? 'info'
          : 'warning'
    const matchedLlm = matchLlmDxItem(entry.code, entry.display)
    return {
      id: `${entry.catalogItemId}:${entry.role}`,
      code: entry.code,
      display: entry.display,
      roleLabel,
      statusLabel,
      tone,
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
        tone: verif === 'confirmed' ? 'success' : verif === 'refuted' ? 'secondary' : 'info',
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
  const deterministicDxIntro = !canShowDxGuidance
    ? undefined
    : stage === 'preliminary-diagnosis'
      ? (zh ? '首版病历已签，可结合主诉与体征形成初步诊断并标记待排鉴别。' : 'v1 EMR signed; record preliminary diagnosis and differentials.')
      : stage === 'confirm-diagnosis'
        ? (zh ? '本院客观报告已回报，请结合结果核实主诊断并为排除项关联依据。' : 'Local reports returned; confirm primary Dx and link evidence for ruled-out items.')
        : stage === 'revise-emr' || stage === 'treatment-plan' || stage === 'complete-encounter'
          ? (zh ? '主诊断已确证，可复核鉴别诊断闭环状态。' : 'Primary diagnosis confirmed; review remaining differentials.')
          : (zh ? '结合问诊与外院已核验资料，先明确重点排查方向。' : 'Review interview and verified records to guide diagnosis.')
  const dxIntro = canShowDxGuidance ? (llmDiagnosis?.intro ?? deterministicDxIntro) : undefined
  const dxRationale = canShowDxGuidance ? revision?.guidance?.rationale?.trim() || undefined : undefined
  const dxMissingEvidence = canShowDxGuidance ? revision?.guidance?.limitation?.trim() || undefined : undefined

  const dxTotal = confirmedEntries.length + draftEntries.length + (hasActiveSpecialtyPack ? differentialCandidates.length + assessmentItems.length : 0)
  const dxCollapsedHint = confirmedEntries.length > 0
    ? `${confirmedEntries[0]!.display}${dxTotal > 1 ? (zh ? ` 等 ${dxTotal} 项` : ` +${dxTotal - 1}`) : ''}`
    : draftEntries.length > 0
      ? `${draftEntries[0]!.display}${zh ? '（待签）' : ' (draft)'}`
      : hasActiveSpecialtyPack && assessmentItems.length > 0
        ? `${truncateText(assessmentItems[0]!.label, 16)}${assessmentItems.length > 1 ? (zh ? ` 等 ${assessmentItems.length} 项` : ` +${assessmentItems.length - 1}`) : ''}`
        : hasActiveSpecialtyPack && differentialCandidates.length > 0
          ? `${truncateText(differentialCandidates[0]!.label, 16)}${differentialCandidates.length > 1 ? (zh ? ` 等 ${differentialCandidates.length} 项` : ` +${differentialCandidates.length - 1}`) : ''}`
          : hasActiveSpecialtyPack
            ? (zh ? '待形成初步诊断' : 'Pending preliminary Dx')
            : (zh ? '普通号 · 未启专病' : 'General · No active pack')

  // 3. Workup (exclude diagnosis facts & deduplicate unit when value already carries it)
  const evidenceHighlights: AdviceOverviewEvidenceEntry[] = (revision?.evidence ?? [])
    .filter(item =>
      !item.sourceLabel?.includes('诊断')
      && !item.recordId.startsWith('Condition/')
      && !item.factId.includes(':Condition:'),
    )
    .slice(0, 6)
    .map(item => {
      const valueTrim = item.value.trim()
      const unitTrim = item.unit?.trim()
      const dedupUnit = unitTrim && !valueTrim.toLowerCase().endsWith(unitTrim.toLowerCase())
        ? unitTrim
        : undefined
      return {
        id: `${item.factId}:${item.version}`,
        label: item.label,
        value: valueTrim,
        ...(dedupUnit ? { unit: dedupUnit } : {}),
        ...(item.abnormal !== undefined ? { abnormal: item.abnormal } : {}),
        ...(item.comparisonSummary ? { comparisonSummary: item.comparisonSummary } : {}),
        ...(item.sourceLabel ? { sourceLabel: item.sourceLabel } : {}),
      }
    })
  const showWorkupGuidance = hasActiveSpecialtyPack || reportCount > 0 || orderedPending.length > 0 || stage === 'order-investigations' || stage === 'awaiting-reports' || stage === 'confirm-diagnosis'
  const deterministicWorkupGoal = !showWorkupGuidance
    ? undefined
    : reportCount > 0
      ? (zh ? '目标：逐份核对已回报告与异常指标，形成客观诊断依据' : 'Goal: Review returned reports and abnormal findings')
      : orderedPending.length > 0
        ? (zh ? '目标：跟进已开检验检查回报进度并及时复核' : 'Goal: Track pending workup results')
        : (zh ? '目标：完善核心检验检查以支持主诊断确证与高危排除' : 'Goal: Order core investigations to confirm Dx and rule out high-risk causes')
  const deterministicWorkupStrategy = !showWorkupGuidance
    ? undefined
    : reportCount > 0
      ? (zh ? '策略：先打开待查看报告全文，全部查看后同步核对病历辅助检查与评估' : 'Strategy: Read unread reports, then reconcile EMR findings and assessment')
      : (zh ? '策略：优先勾选本院可开立的核心检验与功能检查，跨类别自动分单签批' : 'Strategy: Prioritize core lab/exam items; cross-category orders split cleanly on sign')
  const workupGoal = showWorkupGuidance ? (llmWorkup?.goal ?? deterministicWorkupGoal) : undefined
  const workupStrategy = showWorkupGuidance ? (llmWorkup?.strategy ?? deterministicWorkupStrategy) : undefined

  const workupCollapsedHint = reportCount > 0
    ? (zh ? `${reportCount} 份报告${unreadReportCount > 0 ? ` · ${unreadReportCount} 待查看` : ' · 已查看'}` : `${reportCount} report(s)`)
    : hasActiveSpecialtyPack && investigationCandidates.length > 0
      ? (zh ? `推荐检查 ${investigationCandidates.length} 项` : `${investigationCandidates.length} suggested`)
      : orderedPending.length > 0
        ? (zh ? `已开待回报 ${orderedPending.length} 项` : `${orderedPending.length} pending`)
        : (zh ? '暂无检查与报告' : 'No orders or reports')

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
  const openRxGroup = changeset?.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')
  const openRxItems = openRxGroup ? (prescriptionSheetGroupPayloadSchema.safeParse(openRxGroup.payload).data?.items ?? []) : []
  const draftMedications: AdviceOverviewMedicationEntry[] = openRxItems.map(item => {
    const med = catalog?.medications.find(m => m.id === item.catalogItemId)
    return {
      id: `draft-rx:${item.rowId}`,
      display: med ? (zh ? med.nameZh : (med.nameEn ?? med.nameZh)) : item.catalogItemId,
      detail: [item.doseText, item.frequencyCode, item.routeCode, item.courseDays ? `${item.courseDays}${zh ? '天' : 'd'}` : '']
        .filter(Boolean)
        .join(' · '),
    }
  })
  const hasNoMedication = Boolean(detail?.medicationConclusion?.noMedication && !detail.medicationConclusion.noMedication.withdrawal)
  const showTreatmentGuidance = hasActiveSpecialtyPack || issuedMedications.length > 0 || draftMedications.length > 0 || hasNoMedication || stage === 'treatment-plan' || stage === 'complete-encounter'
  const deterministicTreatmentGoal = !showTreatmentGuidance
    ? undefined
    : issuedMedications.length > 0 || hasNoMedication
      ? (zh ? '目标：复核用药结论、随访宣教与完诊核对项' : 'Goal: Verify medication conclusion, follow-up, and completion checklist')
      : (zh ? '目标：在确证主诊断与核实过敏/禁忌后拟定安全用药或无需用药结论' : 'Goal: Formulate safe prescription or no-medication conclusion after confirming Dx')
  const deterministicTreatmentStrategy = !showTreatmentGuidance
    ? undefined
    : allergyLabels.length > 0
      ? (zh ? '策略：严格避开已记录过敏药物，开方签批前核对剂量、疗程与不良反应提示' : 'Strategy: Avoid recorded allergens and verify dose/course prior to signing')
      : (zh ? '策略：遵循循证指南优先选用本院常备目录药品，并明确复诊与急诊警示指征' : 'Strategy: Follow guideline-directed therapy and set clear follow-up red flags')
  const treatmentGoal = showTreatmentGuidance ? (llmTreatment?.goal ?? deterministicTreatmentGoal) : undefined
  const treatmentStrategy = showTreatmentGuidance ? (llmTreatment?.strategy ?? deterministicTreatmentStrategy) : undefined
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

  const treatmentCollapsedHint = issuedMedications.length > 0
    ? (activePrescriptions.length > 1
        ? (zh ? `已签发 ${activePrescriptions.length} 张处方（${issuedMedications.length} 种药）` : `${activePrescriptions.length} Rx issued (${issuedMedications.length} meds)`)
        : (zh ? `已签发 ${issuedMedications.length} 种用药` : `${issuedMedications.length} issued`))
    : hasNoMedication
      ? (zh ? '已确认无需用药' : 'No medication confirmed')
      : draftMedications.length > 0
        ? (zh ? `待签处方 ${draftMedications.length} 种` : `${draftMedications.length} Rx draft(s)`)
        : hasActiveSpecialtyPack && managementCandidates.length > 0
          ? (zh ? `排危核实 ${managementCandidates.length} 项` : `${managementCandidates.length} rule-out check(s)`)
          : prescriptionDraftCount > 0
            ? (zh ? `处方草稿 ${prescriptionDraftCount} 项` : `${prescriptionDraftCount} Rx draft(s)`)
            : allergyLabels.length > 0
              ? (zh ? `过敏警示 ${allergyLabels.length} 项` : `${allergyLabels.length} allergy alert(s)`)
              : (zh ? '待确证主诊断后拟定' : 'Pending confirmed Dx')

  // Stage-aware default open: keep general visit calm & non-leaking while ensuring active candidates & reports are immediately visible
  const defaultOpen: Record<AdviceOverviewCardKey, boolean> = {
    keyInfo: true,
    diagnosis: confirmedEntries.length > 0
      || draftEntries.length > 0
      || (hasActiveSpecialtyPack && (differentialCandidates.length > 0 || assessmentItems.length > 0)),
    workup: reportCount > 0 || orderedPending.length > 0 || (hasActiveSpecialtyPack && investigationCandidates.length > 0),
    treatment: issuedMedications.length > 0
      || draftMedications.length > 0
      || hasNoMedication
      || prescriptionDraftCount > 0
      || (hasActiveSpecialtyPack && (managementCandidates.length > 0 || medicationNotes.length > 0 || Boolean(llmTreatment?.dispositionAlert)))
      || stage === 'treatment-plan'
      || stage === 'complete-encounter',
  }

  return {
    stage,
    stageMeta,
    defaultOpen,
    workingPhrases: stageWorkingPhrases(stage, zh),
    nextActions: deriveNextActions(stage, detail, completion, unreadReportCount, zh),
    keyInfo: {
      collapsedHint: keyInfoCollapsedHint,
      deterministicSummary,
      judgment: keyInfoSummary,
      questions: general?.questions ?? [],
      missing: keyInfoMissing,
      updated: updatedSet.has('judgment') || updatedSet.has('questions') || updatedSet.has('missing'),
    },
    diagnosis: {
      collapsedHint: dxCollapsedHint,
      ...(dxIntro ? { intro: dxIntro } : {}),
      ...(dxRationale ? { rationale: dxRationale } : {}),
      ...(dxMissingEvidence ? { missingEvidence: dxMissingEvidence } : {}),
      ...(supersededNote ? { supersededNote } : {}),
      keyEvidence: canShowDxGuidance
        ? evidenceHighlights.filter(item => item.abnormal === true).slice(0, 3)
        : [],
      confirmedEntries,
      draftEntries,
      assessmentItems,
      candidateAnnotations,
      updated: updatedSet.has('differential'),
    },
    workup: {
      collapsedHint: workupCollapsedHint,
      ...(workupGoal ? { goal: workupGoal } : {}),
      ...(workupStrategy ? { strategy: workupStrategy } : {}),
      orderedPending,
      evidenceHighlights,
      reportCount,
      unreadReportCount,
      updated: updatedSet.has('investigation'),
    },
    treatment: {
      collapsedHint: treatmentCollapsedHint,
      ...(treatmentGoal ? { goal: treatmentGoal } : {}),
      ...(treatmentStrategy ? { strategy: treatmentStrategy } : {}),
      ...(attentionNote ? { attentionNote } : {}),
      ...(admissionAssessmentHint ? { admissionAssessmentHint } : {}),
      medicationNotes,
      allergyLabels,
      issuedMedications,
      draftMedications,
      hasNoMedication,
      updated: updatedSet.has('management'),
    },
  }
}
