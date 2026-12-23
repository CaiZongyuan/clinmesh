import type {
  ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import type {
  OutpatientAdviceCandidate,
  OutpatientAdviceRevision,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  ClinicalDocumentContent,
  DoctorCaseDetail,
  EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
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
}

export interface AdviceOverviewOrderedWorkupEntry {
  readonly id: string
  readonly name: string
  readonly category: string
}

export interface AdviceOverviewMedicationEntry {
  readonly id: string
  readonly display: string
  readonly detail: string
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
    readonly confirmedEntries: readonly AdviceOverviewDiagnosisEntry[]
    readonly updated: boolean
  }
  readonly workup: {
    readonly collapsedHint: string
    readonly orderedPending: readonly AdviceOverviewOrderedWorkupEntry[]
    readonly reportCount: number
    readonly unreadReportCount: number
    readonly updated: boolean
  }
  readonly treatment: {
    readonly collapsedHint: string
    readonly allergyLabels: readonly string[]
    readonly issuedMedications: readonly AdviceOverviewMedicationEntry[]
    readonly hasNoMedication: boolean
    readonly updated: boolean
  }
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim().replace(/\s+/gu, ' ')
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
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

  const activeRx = detail.medicationConclusion?.prescription
  const hasActiveRx = activeRx !== undefined && activeRx.status !== 'withdrawn'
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
        })
      }
    }
    for (const req of detail.examinationRequests?.requests ?? []) {
      if (req.status !== 'cancelled' && !req.report) {
        orderedPending.push({ id: `exam:${req.id}`, name: req.service.name, category: zh ? '功能检查' : 'Exam' })
      }
    }
    for (const req of detail.imagingRequests?.requests ?? []) {
      if (req.status !== 'cancelled' && !req.report) {
        orderedPending.push({ id: `img:${req.id}`, name: req.service.name, category: zh ? '放射检查' : 'Imaging' })
      }
    }
    for (const req of detail.pathologyRequests?.requests ?? []) {
      if (req.status !== 'cancelled' && !req.report) {
        orderedPending.push({ id: `path:${req.id}`, name: req.service.name, category: zh ? '病理会诊' : 'Pathology' })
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
  const keyInfoCollapsedHint = truncateText(
    general?.judgment
    || readLatestNoteField(detail, workingDocument, 'chiefComplaint')
    || detail?.presentation?.chiefComplaint
    || deterministicSummary,
    24,
  )

  // 2. Confirmed Diagnoses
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
    return {
      id: `${entry.catalogItemId}:${entry.role}`,
      code: entry.code,
      display: entry.display,
      roleLabel,
      statusLabel,
      tone,
      ...(entry.note?.trim() ? { note: entry.note.trim() } : {}),
    }
  })
  const dxTotal = confirmedEntries.length + (hasActiveSpecialtyPack ? differentialCandidates.length : 0)
  const dxCollapsedHint = confirmedEntries.length > 0
    ? `${confirmedEntries[0]!.display}${dxTotal > 1 ? (zh ? ` 等 ${dxTotal} 项` : ` +${dxTotal - 1}`) : ''}`
    : hasActiveSpecialtyPack && differentialCandidates.length > 0
      ? `${truncateText(differentialCandidates[0]!.label, 16)}${differentialCandidates.length > 1 ? (zh ? ` 等 ${differentialCandidates.length} 项` : ` +${differentialCandidates.length - 1}`) : ''}`
      : hasActiveSpecialtyPack
        ? (zh ? '待形成初步诊断' : 'Pending preliminary Dx')
        : (zh ? '普通号 · 未启专病' : 'General · No active pack')

  // 3. Workup
  const workupCollapsedHint = reportCount > 0
    ? (zh ? `${reportCount} 份报告${unreadReportCount > 0 ? ` · ${unreadReportCount} 待查看` : ' · 已查看'}` : `${reportCount} report(s)`)
    : hasActiveSpecialtyPack && investigationCandidates.length > 0
      ? (zh ? `推荐检查 ${investigationCandidates.length} 项` : `${investigationCandidates.length} suggested`)
      : orderedPending.length > 0
        ? (zh ? `已开待回报 ${orderedPending.length} 项` : `${orderedPending.length} pending`)
        : (zh ? '暂无检查与报告' : 'No orders or reports')

  // 4. Treatment & Safety
  const allergyLabels = (detail?.allergies ?? []).map(item => item.display || item.code).filter(Boolean)
  const activePrescription = detail?.medicationConclusion?.prescription
  const issuedMedications: AdviceOverviewMedicationEntry[] = activePrescription && activePrescription.status !== 'withdrawn'
    ? activePrescription.items.map((item, idx) => ({
        id: `${item.catalogItemId}:${idx}`,
        display: item.display,
        detail: [item.doseText, item.frequencyCode, item.routeCode, item.courseDays ? `${item.courseDays}${zh ? '天' : 'd'}` : '']
          .filter(Boolean)
          .join(' · '),
      }))
    : []
  const hasNoMedication = Boolean(detail?.medicationConclusion?.noMedication && !detail.medicationConclusion.noMedication.withdrawal)
  const treatmentCollapsedHint = issuedMedications.length > 0
    ? (zh ? `已签发 ${issuedMedications.length} 种用药` : `${issuedMedications.length} issued`)
    : hasNoMedication
      ? (zh ? '已确认无需用药' : 'No medication confirmed')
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
    diagnosis: confirmedEntries.length > 0 || (hasActiveSpecialtyPack && differentialCandidates.length > 0),
    workup: reportCount > 0 || orderedPending.length > 0 || (hasActiveSpecialtyPack && investigationCandidates.length > 0),
    treatment: issuedMedications.length > 0
      || hasNoMedication
      || prescriptionDraftCount > 0
      || (hasActiveSpecialtyPack && managementCandidates.length > 0)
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
      judgment: general?.judgment,
      questions: general?.questions ?? [],
      missing: general?.missing ?? [],
      updated: updatedSet.has('judgment') || updatedSet.has('questions') || updatedSet.has('missing'),
    },
    diagnosis: {
      collapsedHint: dxCollapsedHint,
      confirmedEntries,
      updated: updatedSet.has('differential'),
    },
    workup: {
      collapsedHint: workupCollapsedHint,
      orderedPending,
      reportCount,
      unreadReportCount,
      updated: updatedSet.has('investigation'),
    },
    treatment: {
      collapsedHint: treatmentCollapsedHint,
      allergyLabels,
      issuedMedications,
      hasNoMedication,
      updated: updatedSet.has('management'),
    },
  }
}
