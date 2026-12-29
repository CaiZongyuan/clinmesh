import type {
  ClinicalCatalog,
  DoctorCompletedCaseDetail,
  DoctorCompletedCaseTimelineEvent,
} from '@clinmesh/contracts/his'
import { isActiveOutpatientPrescription } from '@clinmesh/core/medication-safety'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon, Clock3Icon } from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  getWorkspaceMessages,
  type WorkspaceLocale,
  type WorkspaceMessageKey,
} from '../../shell/workspace-i18n.ts'
import { diagnosisStatusLabel } from './diagnosis-status-label.ts'
import {
  EXAMINATION_ABNORMAL_PATTERN,
  formatCompletedLabRawValue,
  hasPositiveImpressionFinding,
  resolveCompletedLaboratoryName,
  resolveCompletedMedicationHistory,
} from './completed-case-governance-model.ts'

export const timelineMessageKeys = {
  'clinical-document-revised': 'timeline_clinicalDocumentRevised',
  'clinical-document-signed': 'timeline_clinicalDocumentSigned',
  'consultation-recorded': 'timeline_consultationRecorded',
  'diagnosis-confirmed': 'timeline_diagnosisConfirmed',
  'encounter-completed': 'timeline_encounterCompleted',
  'examination-report-acknowledged': 'timeline_examinationReportAcknowledged',
  'examination-report-issued': 'timeline_examinationReportIssued',
  'examination-report-revised': 'timeline_examinationReportRevised',
  'examination-request-cancelled': 'timeline_examinationRequestCancelled',
  'examination-request-draft-deleted': 'timeline_examinationRequestDraftDeleted',
  'examination-request-issued': 'timeline_examinationRequestIssued',
  'imaging-report-acknowledged': 'timeline_imagingReportAcknowledged',
  'imaging-report-issued': 'timeline_imagingReportIssued',
  'imaging-report-revised': 'timeline_imagingReportRevised',
  'imaging-request-cancelled': 'timeline_imagingRequestCancelled',
  'imaging-request-draft-deleted': 'timeline_imagingRequestDraftDeleted',
  'imaging-request-issued': 'timeline_imagingRequestIssued',
  'laboratory-report-acknowledged': 'timeline_laboratoryReportAcknowledged',
  'laboratory-report-issued': 'timeline_laboratoryReportIssued',
  'laboratory-report-revised': 'timeline_laboratoryReportRevised',
  'laboratory-request-draft-deleted': 'timeline_laboratoryRequestDraftDeleted',
  'pathology-report-acknowledged': 'timeline_pathologyReportAcknowledged',
  'pathology-report-issued': 'timeline_pathologyReportIssued',
  'pathology-report-revised': 'timeline_pathologyReportRevised',
  'pathology-request-cancelled': 'timeline_pathologyRequestCancelled',
  'pathology-request-draft-deleted': 'timeline_pathologyRequestDraftDeleted',
  'pathology-request-issued': 'timeline_pathologyRequestIssued',
  'laboratory-request-cancelled': 'timeline_laboratoryRequestCancelled',
  'laboratory-request-issued': 'timeline_laboratoryRequestIssued',
  'no-medication-confirmed': 'timeline_noMedicationConfirmed',
  'no-medication-withdrawn': 'timeline_noMedicationWithdrawn',
  'prescription-draft-deleted': 'timeline_prescriptionDraftDeleted',
  'prescription-issued': 'timeline_prescriptionIssued',
  'prescription-withdrawn': 'timeline_prescriptionWithdrawn',
} satisfies Record<DoctorCompletedCaseTimelineEvent['kind'], WorkspaceMessageKey>

const draftDeletionKinds = new Set<DoctorCompletedCaseTimelineEvent['kind']>([
  'examination-request-draft-deleted',
  'imaging-request-draft-deleted',
  'laboratory-request-draft-deleted',
  'pathology-request-draft-deleted',
  'prescription-draft-deleted',
])

const CLINICAL_TIME_ZONE = 'Asia/Shanghai'

const dayKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: CLINICAL_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const fullDateTimeFormatters = {
  'en-US': new Intl.DateTimeFormat('en-US', { timeZone: CLINICAL_TIME_ZONE, dateStyle: 'medium', timeStyle: 'medium' }),
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { timeZone: CLINICAL_TIME_ZONE, dateStyle: 'medium', timeStyle: 'medium' }),
} satisfies Record<WorkspaceLocale, Intl.DateTimeFormat>

const clockTimeFormatters = {
  'en-US': new Intl.DateTimeFormat('en-US', { timeZone: CLINICAL_TIME_ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { timeZone: CLINICAL_TIME_ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
} satisfies Record<WorkspaceLocale, Intl.DateTimeFormat>

const shortClockFormatters = {
  'en-US': new Intl.DateTimeFormat('en-US', { timeZone: CLINICAL_TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false }),
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { timeZone: CLINICAL_TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false }),
} satisfies Record<WorkspaceLocale, Intl.DateTimeFormat>

const monthDayTimeFormatters = {
  'en-US': new Intl.DateTimeFormat('en-US', { timeZone: CLINICAL_TIME_ZONE, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }),
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { timeZone: CLINICAL_TIME_ZONE, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }),
} satisfies Record<WorkspaceLocale, Intl.DateTimeFormat>

type TimelineTone = 'destructive' | 'info' | 'muted' | 'primary' | 'success' | 'warning'
type CompletedLabRequest = DoctorCompletedCaseDetail['laboratoryRequests'][number]
type CompletedLabReport = NonNullable<CompletedLabRequest['report']>
type CompletedExamRequest = DoctorCompletedCaseDetail['examinationRequests'][number]
type CompletedImagingRequest = DoctorCompletedCaseDetail['imagingRequests'][number]
type CompletedPathologyRequest = DoctorCompletedCaseDetail['pathologyRequests'][number]
type CompletedDocument = DoctorCompletedCaseDetail['clinicalDocuments'][number]
type CompletedTurn = NonNullable<DoctorCompletedCaseDetail['consultation']>['turns'][number]

interface TimelineLookup {
  documentsByCompositionRef: Map<string, CompletedDocument>
  examAcksByRef: Map<string, { request: CompletedExamRequest; report: NonNullable<CompletedExamRequest['report']> }>
  examReportsByRef: Map<string, { request: CompletedExamRequest; report: NonNullable<CompletedExamRequest['report']> }>
  examRequestsByReqRef: Map<string, CompletedExamRequest>
  examRequestsByServiceReqRef: Map<string, CompletedExamRequest>
  imagingAcksByRef: Map<string, { request: CompletedImagingRequest; report: NonNullable<CompletedImagingRequest['report']> }>
  imagingReportsByRef: Map<string, { request: CompletedImagingRequest; report: NonNullable<CompletedImagingRequest['report']> }>
  imagingRequestsByReqRef: Map<string, CompletedImagingRequest>
  imagingRequestsByServiceReqRef: Map<string, CompletedImagingRequest>
  labAcksByRef: Map<string, { request: CompletedLabRequest; report: CompletedLabReport }>
  labReportsByRef: Map<string, { request: CompletedLabRequest; report: CompletedLabReport }>
  labRequestsByReqRef: Map<string, CompletedLabRequest>
  labRequestsByServiceReqRef: Map<string, CompletedLabRequest>
  pathologyAcksByRef: Map<string, { request: CompletedPathologyRequest; report: NonNullable<CompletedPathologyRequest['report']> }>
  pathologyReportsByRef: Map<string, { request: CompletedPathologyRequest; report: NonNullable<CompletedPathologyRequest['report']> }>
  pathologyRequestsByReqRef: Map<string, CompletedPathologyRequest>
  pathologyRequestsByServiceReqRef: Map<string, CompletedPathologyRequest>
  turnsByRef: Map<string, CompletedTurn>
}

interface TimelineEntryMeta {
  badge?: { label: string; variant: 'destructive' | 'outline' | 'secondary' | 'success' | 'warning' } | undefined
  detailLines: string[]
  subject?: string | undefined
  tone: TimelineTone
}

type TimelineDisplayItem =
  | {
      events: DoctorCompletedCaseTimelineEvent[]
      keyId: string
      kind: 'consultation-group'
      turns: Array<{ event: DoctorCompletedCaseTimelineEvent; turn: CompletedTurn | undefined }>
    }
  | {
      event: DoctorCompletedCaseTimelineEvent
      keyId: string
      kind: 'single'
    }

const dotClassByTone: Record<TimelineTone, string> = {
  destructive: 'bg-destructive',
  info: 'bg-info',
  muted: 'bg-muted-foreground/45',
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
}

function truncateText(text: string, maxLength = 88): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength - 1)}…`
}

function localDayKey(iso: string): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso.slice(0, 10)
  return dayKeyFormatter.format(date)
}

function formatCompactTimestamp(iso: string, locale: WorkspaceLocale, multiDay: boolean): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  return multiDay ? monthDayTimeFormatters[locale].format(date) : clockTimeFormatters[locale].format(date)
}

function formatFullTimestamp(iso: string, locale: WorkspaceLocale): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  return fullDateTimeFormatters[locale].format(date)
}

function formatShortClock(iso: string, locale: WorkspaceLocale): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  return shortClockFormatters[locale].format(date)
}

function buildLookup(detail: DoctorCompletedCaseDetail): TimelineLookup {
  const lookup: TimelineLookup = {
    documentsByCompositionRef: new Map(),
    examAcksByRef: new Map(),
    examReportsByRef: new Map(),
    examRequestsByReqRef: new Map(),
    examRequestsByServiceReqRef: new Map(),
    imagingAcksByRef: new Map(),
    imagingReportsByRef: new Map(),
    imagingRequestsByReqRef: new Map(),
    imagingRequestsByServiceReqRef: new Map(),
    labAcksByRef: new Map(),
    labReportsByRef: new Map(),
    labRequestsByReqRef: new Map(),
    labRequestsByServiceReqRef: new Map(),
    pathologyAcksByRef: new Map(),
    pathologyReportsByRef: new Map(),
    pathologyRequestsByReqRef: new Map(),
    pathologyRequestsByServiceReqRef: new Map(),
    turnsByRef: new Map(),
  }

  for (const turn of detail.consultation?.turns ?? []) {
    lookup.turnsByRef.set(`ConsultationTurn/${turn.id}`, turn)
  }
  for (const doc of detail.clinicalDocuments) {
    lookup.documentsByCompositionRef.set(`Composition/${doc.compositionId}`, doc)
  }
  for (const request of detail.laboratoryRequests) {
    lookup.labRequestsByReqRef.set(`LaboratoryRequest/${request.id}`, request)
    lookup.labRequestsByServiceReqRef.set(`ServiceRequest/${request.serviceRequestId}`, request)
    for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
      lookup.labReportsByRef.set(`DiagnosticReport/${report.diagnosticReportId}`, { request, report })
      if (report.acknowledgement !== undefined) {
        lookup.labAcksByRef.set(`ReportAcknowledgement/${report.acknowledgement.id}`, { request, report })
      }
    }
  }
  for (const request of detail.examinationRequests) {
    lookup.examRequestsByReqRef.set(`ExaminationRequest/${request.id}`, request)
    lookup.examRequestsByServiceReqRef.set(`ServiceRequest/${request.serviceRequestId}`, request)
    for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
      lookup.examReportsByRef.set(`DiagnosticReport/${report.diagnosticReportId}`, { request, report })
      if (report.acknowledgement !== undefined) {
        lookup.examAcksByRef.set(`ReportAcknowledgement/${report.acknowledgement.id}`, { request, report })
      }
    }
  }
  for (const request of detail.imagingRequests) {
    lookup.imagingRequestsByReqRef.set(`ImagingRequest/${request.id}`, request)
    lookup.imagingRequestsByServiceReqRef.set(`ServiceRequest/${request.serviceRequestId}`, request)
    for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
      lookup.imagingReportsByRef.set(`DiagnosticReport/${report.diagnosticReportId}`, { request, report })
      if (report.acknowledgement !== undefined) {
        lookup.imagingAcksByRef.set(`ReportAcknowledgement/${report.acknowledgement.id}`, { request, report })
      }
    }
  }
  for (const request of detail.pathologyRequests) {
    lookup.pathologyRequestsByReqRef.set(`PathologyRequest/${request.id}`, request)
    lookup.pathologyRequestsByServiceReqRef.set(`ServiceRequest/${request.serviceRequestId}`, request)
    for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
      lookup.pathologyReportsByRef.set(`DiagnosticReport/${report.diagnosticReportId}`, { request, report })
      if (report.acknowledgement !== undefined) {
        lookup.pathologyAcksByRef.set(`ReportAcknowledgement/${report.acknowledgement.id}`, { request, report })
      }
    }
  }

  return lookup
}

function formatLabResultValue(result: CompletedLabReport['results'][number], locale: WorkspaceLocale): string {
  const raw = formatCompletedLabRawValue(result.value, locale)
  const unit = result.unit?.display ? ` ${result.unit.display}` : ''
  const arrow = result.interpretation === 'high'
    ? ' ↑'
    : result.interpretation === 'low'
      ? ' ↓'
      : ''
  return `${result.display} ${raw}${unit}${arrow}`
}

function describeEvent(
  event: DoctorCompletedCaseTimelineEvent,
  detail: DoctorCompletedCaseDetail,
  lookup: TimelineLookup,
  catalog: ClinicalCatalog | undefined,
  locale: WorkspaceLocale,
): TimelineEntryMeta {
  const zh = locale === 'zh-CN'
  switch (event.kind) {
    case 'consultation-recorded': {
      const turn = lookup.turnsByRef.get(event.reference)
      const speakerLabel = turn === undefined
        ? undefined
        : turn.speaker === 'doctor'
          ? (zh ? '医生' : 'Doctor')
          : (zh ? '患者' : 'Patient')
      return {
        badge: speakerLabel === undefined ? undefined : { label: speakerLabel, variant: 'outline' },
        detailLines: turn === undefined ? [] : [truncateText(turn.messageText, 96)],
        tone: 'info',
      }
    }
    case 'clinical-document-signed':
    case 'clinical-document-revised': {
      const doc = lookup.documentsByCompositionRef.get(event.reference)
      const detailLines: string[] = []
      if (doc !== undefined) {
        if (doc.revisionReason !== undefined) {
          detailLines.push(zh ? `修订原因：${truncateText(doc.revisionReason, 96)}` : `Revision reason: ${truncateText(doc.revisionReason, 96)}`)
        } else if ('chiefComplaint' in doc.content && doc.content.chiefComplaint.trim().length > 0) {
          detailLines.push(zh ? `主诉：${truncateText(doc.content.chiefComplaint, 88)}` : `Chief complaint: ${truncateText(doc.content.chiefComplaint, 88)}`)
        } else if (doc.content.assessment.trim().length > 0) {
          detailLines.push(zh ? `评估：${truncateText(doc.content.assessment, 88)}` : `Assessment: ${truncateText(doc.content.assessment, 88)}`)
        }
      }
      return {
        badge: doc === undefined ? undefined : { label: zh ? `第 ${doc.revisionNumber} 版` : `v${doc.revisionNumber}`, variant: 'secondary' },
        detailLines,
        tone: 'info',
      }
    }
    case 'diagnosis-confirmed': {
      const revisions = [
        ...(detail.diagnosisHistory ?? []),
        ...(detail.diagnosis === undefined ? [] : [detail.diagnosis]),
      ]
      const diagnosis = revisions.find(item => (
        event.reference === `DiagnosisConfirmation/${item.id}`
        || item.entries.some(entry => event.reference === `Condition/${entry.conditionId}`)
      ))
      if (diagnosis === undefined) return { detailLines: [], tone: 'info' }
      const primary = diagnosis.entries.find(entry => entry.role === 'primary') ?? diagnosis.entries[0]
      const secondaryCount = diagnosis.entries.filter(entry => entry.role === 'secondary').length
      const summary = primary === undefined
        ? []
        : [
            zh
              ? `主诊断：${primary.display} (${primary.code}) · ${diagnosisStatusLabel(locale, primary.verificationStatus)}${secondaryCount > 0 ? `；次诊断 ${secondaryCount} 项` : ''}`
              : `Primary: ${primary.display} (${primary.code}) · ${diagnosisStatusLabel(locale, primary.verificationStatus)}${secondaryCount > 0 ? `; ${secondaryCount} secondary` : ''}`,
          ]
      return {
        badge: { label: zh ? `版本 ${diagnosis.revisionNumber}` : `Revision ${diagnosis.revisionNumber}`, variant: 'secondary' },
        detailLines: summary,
        tone: 'info',
      }
    }
    case 'laboratory-request-issued': {
      const request = lookup.labRequestsByServiceReqRef.get(event.reference)
      return {
        detailLines: [],
        subject: request === undefined ? undefined : resolveCompletedLaboratoryName(request, catalog, locale),
        tone: 'primary',
      }
    }
    case 'laboratory-request-cancelled': {
      const request = lookup.labRequestsByReqRef.get(event.reference)
      return {
        badge: { label: zh ? '已取消' : 'Cancelled', variant: 'outline' },
        detailLines: [],
        subject: request === undefined ? undefined : resolveCompletedLaboratoryName(request, catalog, locale),
        tone: 'muted',
      }
    }
    case 'laboratory-report-issued':
    case 'laboratory-report-revised': {
      const entry = lookup.labReportsByRef.get(event.reference)
      if (entry === undefined) return { detailLines: [], tone: 'success' }
      const { report, request } = entry
      const subject = resolveCompletedLaboratoryName(request, catalog, locale)
      const criticalResults = report.results.filter(result => result.critical === true)
      const abnormalResults = report.results.filter(
        result => result.interpretation !== undefined && result.interpretation !== 'normal',
      )
      const highlighted = (criticalResults.length > 0 ? criticalResults : abnormalResults).slice(0, 3)
      const detailLines: string[] = []
      if (highlighted.length > 0) {
        const extraCount = abnormalResults.length - highlighted.length
        const formatted = highlighted.map(result => formatLabResultValue(result, locale)).join('；')
        detailLines.push(
          extraCount > 0
            ? (zh ? `${formatted} 等 ${abnormalResults.length} 项异常` : `${formatted} (+${extraCount} abnormal)`)
            : formatted,
        )
      } else if (report.conclusion.trim().length > 0) {
        detailLines.push(truncateText(report.conclusion, 96))
      }
      if (report.revisionReason !== undefined) {
        detailLines.push(zh ? `更正原因：${truncateText(report.revisionReason, 80)}` : `Revision reason: ${truncateText(report.revisionReason, 80)}`)
      }
      const hasCritical = criticalResults.length > 0
      const hasAbnormal = abnormalResults.length > 0
      return {
        badge: hasCritical
          ? { label: zh ? '危急值' : 'Critical', variant: 'destructive' }
          : hasAbnormal
            ? { label: zh ? `${abnormalResults.length} 项异常` : `${abnormalResults.length} abnormal`, variant: 'warning' }
            : report.revisionNumber > 1
              ? { label: zh ? `第 ${report.revisionNumber} 版` : `v${report.revisionNumber}`, variant: 'secondary' }
              : { label: zh ? '正常' : 'Normal', variant: 'success' },
        detailLines,
        subject,
        tone: hasCritical ? 'destructive' : hasAbnormal ? 'warning' : 'success',
      }
    }
    case 'laboratory-report-acknowledged': {
      const entry = lookup.labAcksByRef.get(event.reference)
      return {
        detailLines: [],
        subject: entry === undefined ? undefined : resolveCompletedLaboratoryName(entry.request, catalog, locale),
        tone: 'success',
      }
    }
    case 'examination-request-issued': {
      const request = lookup.examRequestsByServiceReqRef.get(event.reference)
      return { detailLines: [], subject: request?.service.name, tone: 'primary' }
    }
    case 'examination-request-cancelled': {
      const request = lookup.examRequestsByReqRef.get(event.reference)
      return {
        badge: { label: zh ? '已取消' : 'Cancelled', variant: 'outline' },
        detailLines: [],
        subject: request?.service.name,
        tone: 'muted',
      }
    }
    case 'examination-report-issued':
    case 'examination-report-revised': {
      const entry = lookup.examReportsByRef.get(event.reference)
      const impression = entry?.report.impression
      const hasAbnormal = entry?.report.results.some(
        result => result.interpretation !== undefined && result.interpretation !== 'normal',
      ) === true || (impression !== undefined && hasPositiveImpressionFinding(impression, EXAMINATION_ABNORMAL_PATTERN))
      const detailLines: string[] = []
      if (impression !== undefined) detailLines.push(truncateText(impression, 96))
      if (entry?.report.revisionReason !== undefined) {
        detailLines.push(zh ? `更正原因：${truncateText(entry.report.revisionReason, 80)}` : `Revision reason: ${truncateText(entry.report.revisionReason, 80)}`)
      }
      return {
        badge: hasAbnormal
          ? { label: zh ? '提示异常' : 'Abnormal', variant: 'warning' }
          : entry !== undefined && entry.report.revisionNumber > 1
            ? { label: zh ? `第 ${entry.report.revisionNumber} 版` : `v${entry.report.revisionNumber}`, variant: 'secondary' }
            : undefined,
        detailLines,
        subject: entry?.request.service.name,
        tone: hasAbnormal ? 'warning' : 'success',
      }
    }
    case 'examination-report-acknowledged': {
      const entry = lookup.examAcksByRef.get(event.reference)
      return { detailLines: [], subject: entry?.request.service.name, tone: 'success' }
    }
    case 'imaging-request-issued': {
      const request = lookup.imagingRequestsByServiceReqRef.get(event.reference)
      return { detailLines: [], subject: request?.service.name, tone: 'primary' }
    }
    case 'imaging-request-cancelled': {
      const request = lookup.imagingRequestsByReqRef.get(event.reference)
      return {
        badge: { label: zh ? '已取消' : 'Cancelled', variant: 'outline' },
        detailLines: [],
        subject: request?.service.name,
        tone: 'muted',
      }
    }
    case 'imaging-report-issued':
    case 'imaging-report-revised': {
      const entry = lookup.imagingReportsByRef.get(event.reference)
      const detailLines: string[] = []
      if (entry?.report.impression) detailLines.push(truncateText(entry.report.impression, 96))
      if (entry?.report.revisionReason) {
        detailLines.push(zh ? `更正原因：${truncateText(entry.report.revisionReason, 80)}` : `Revision reason: ${truncateText(entry.report.revisionReason, 80)}`)
      }
      return {
        badge: entry && entry.report.revisionNumber > 1
          ? { label: zh ? `第 ${entry.report.revisionNumber} 版` : `v${entry.report.revisionNumber}`, variant: 'secondary' }
          : undefined,
        detailLines,
        subject: entry?.request.service.name,
        tone: 'success',
      }
    }
    case 'imaging-report-acknowledged': {
      const entry = lookup.imagingAcksByRef.get(event.reference)
      return { detailLines: [], subject: entry?.request.service.name, tone: 'success' }
    }
    case 'pathology-request-issued': {
      const request = lookup.pathologyRequestsByServiceReqRef.get(event.reference)
      return { detailLines: [], subject: request?.service.name, tone: 'primary' }
    }
    case 'pathology-request-cancelled': {
      const request = lookup.pathologyRequestsByReqRef.get(event.reference)
      return {
        badge: { label: zh ? '已取消' : 'Cancelled', variant: 'outline' },
        detailLines: [],
        subject: request?.service.name,
        tone: 'muted',
      }
    }
    case 'pathology-report-issued':
    case 'pathology-report-revised': {
      const entry = lookup.pathologyReportsByRef.get(event.reference)
      const detailLines: string[] = []
      if (entry?.report.diagnosis) detailLines.push(truncateText(entry.report.diagnosis, 96))
      if (entry?.report.revisionReason) {
        detailLines.push(zh ? `更正原因：${truncateText(entry.report.revisionReason, 80)}` : `Revision reason: ${truncateText(entry.report.revisionReason, 80)}`)
      }
      return {
        badge: entry && entry.report.revisionNumber > 1
          ? { label: zh ? `第 ${entry.report.revisionNumber} 版` : `v${entry.report.revisionNumber}`, variant: 'secondary' }
          : undefined,
        detailLines,
        subject: entry?.request.service.name,
        tone: 'success',
      }
    }
    case 'pathology-report-acknowledged': {
      const entry = lookup.pathologyAcksByRef.get(event.reference)
      return { detailLines: [], subject: entry?.request.service.name, tone: 'success' }
    }
    case 'prescription-issued': {
      const { allPrescriptions } = resolveCompletedMedicationHistory(detail.medicationConclusion)
      const prescription = allPrescriptions.find(item => `Prescription/${item.id}` === event.reference)
        ?? detail.medicationConclusion?.prescriptions?.[0]
      if (prescription === undefined) return { detailLines: [], tone: 'success' }
      const names = prescription.items.slice(0, 3).map(item => item.display)
      const summary = prescription.items.length > 3
        ? (zh ? `${names.join('、')} 等 ${prescription.items.length} 种药品` : `${names.join(', ')} (+${prescription.items.length - 3} more)`)
        : names.join(zh ? '、' : ', ')
      return {
        badge: { label: prescription.number, variant: 'secondary' },
        detailLines: summary ? [summary] : [],
        tone: 'success',
      }
    }
    case 'prescription-withdrawn': {
      const { allPrescriptions } = resolveCompletedMedicationHistory(detail.medicationConclusion)
      const prescription = allPrescriptions.find(
        item => (item.withdrawal !== undefined && `PrescriptionWithdrawal/${item.withdrawal.id}` === event.reference)
          || event.relatedReferences.includes(`Prescription/${item.id}`),
      ) ?? detail.medicationConclusion?.prescriptions?.[0]
      return {
        badge: prescription === undefined ? undefined : { label: prescription.number, variant: 'outline' },
        detailLines: [],
        tone: 'muted',
      }
    }
    case 'no-medication-confirmed': {
      return {
        detailLines: [zh ? '本诊次确认无需开具药品处方' : 'Confirmed no medication prescription needed'],
        tone: 'success',
      }
    }
    case 'no-medication-withdrawn': {
      return {
        badge: { label: zh ? '已撤回' : 'Withdrawn', variant: 'outline' },
        detailLines: [zh ? '已撤回无需用药结论，恢复用药评估与开方' : 'Withdrew no-medication conclusion to resume prescribing'],
        tone: 'muted',
      }
    }
    case 'encounter-completed': {
      const parts: string[] = []
      const latestDoc = detail.clinicalDocuments.toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
      if (latestDoc !== undefined) {
        parts.push(zh ? `生效病历第 ${latestDoc.revisionNumber} 版` : `Signed record v${latestDoc.revisionNumber}`)
      }
      const primaryDiagnosis = detail.diagnosis?.entries.find(entry => entry.role === 'primary') ?? detail.diagnosis?.entries[0]
      if (primaryDiagnosis !== undefined) {
        parts.push(zh ? `主诊断 ${primaryDiagnosis.display}` : `Primary dx: ${primaryDiagnosis.display}`)
      }
      const activeInvestigations = [
        ...detail.laboratoryRequests,
        ...detail.examinationRequests,
        ...detail.imagingRequests,
        ...detail.pathologyRequests,
      ].filter(request => request.status !== 'cancelled').length
      if (activeInvestigations > 0) {
        parts.push(zh ? `有效检查／检验 ${activeInvestigations} 项` : `${activeInvestigations} active investigation(s)`)
      }
      const activePrescriptions = (detail.medicationConclusion?.prescriptions ?? []).filter(isActiveOutpatientPrescription)
      if (activePrescriptions.length > 0) {
        const totalItems = activePrescriptions.reduce((sum, rx) => sum + rx.items.length, 0)
        parts.push(zh
          ? `处方 ${totalItems} 种药品`
          : `${totalItems} prescribed medication(s)`)
      } else if (detail.medicationConclusion?.noMedication !== undefined) {
        parts.push(zh ? '无需用药' : 'No medication')
      }
      return {
        detailLines: parts.length === 0 ? [] : [parts.join(' · ')],
        tone: 'success',
      }
    }
    default:
      return { detailLines: [], tone: 'muted' }
  }
}

type TimelineDomainFilter = 'all' | 'consultation' | 'document' | 'diagnosis' | 'diagnostics' | 'medication'

function eventDomain(kind: DoctorCompletedCaseTimelineEvent['kind']): Exclude<TimelineDomainFilter, 'all'> | 'encounter' {
  if (kind === 'consultation-recorded') return 'consultation'
  if (kind === 'clinical-document-signed' || kind === 'clinical-document-revised') return 'document'
  if (kind === 'diagnosis-confirmed') return 'diagnosis'
  if (
    kind === 'prescription-issued'
    || kind === 'prescription-withdrawn'
    || kind === 'prescription-draft-deleted'
    || kind === 'no-medication-confirmed'
    || kind === 'no-medication-withdrawn'
  ) return 'medication'
  if (kind === 'encounter-completed') return 'encounter'
  return 'diagnostics'
}

export function CompletedCaseTimeline({
  catalog,
  detail,
  locale,
  onSelectReference,
  showDomainFilters = false,
}: {
  catalog: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  onSelectReference?: ((reference: string) => void) | undefined
  showDomainFilters?: boolean | undefined
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const [domainFilter, setDomainFilter] = useState<TimelineDomainFilter>('all')

  const { displayItems, draftDeletionEvents, multiDay, lookup } = useMemo(() => {
    const sorted = detail.timeline
      .map((event, index) => ({ event, index, timestamp: Date.parse(event.occurredAt) }))
      .toSorted((left, right) => {
        if (Number.isFinite(left.timestamp) && Number.isFinite(right.timestamp) && left.timestamp !== right.timestamp) {
          return left.timestamp - right.timestamp
        }
        return left.index - right.index
      })
      .map(item => item.event)

    const builtLookup = buildLookup(detail)
    const days = new Set(sorted.map(event => localDayKey(event.occurredAt)))
    const drafts: DoctorCompletedCaseTimelineEvent[] = []
    const milestones: DoctorCompletedCaseTimelineEvent[] = []

    for (const event of sorted) {
      if (draftDeletionKinds.has(event.kind)) {
        drafts.push(event)
      } else {
        milestones.push(event)
      }
    }

    const items: TimelineDisplayItem[] = []
    for (let index = 0; index < milestones.length; index += 1) {
      const current = milestones[index]
      if (current === undefined) continue
      if (current.kind === 'consultation-recorded') {
        const run: DoctorCompletedCaseTimelineEvent[] = [current]
        while (index + 1 < milestones.length) {
          const next = milestones[index + 1]
          if (next === undefined || next.kind !== 'consultation-recorded') break
          index += 1
          run.push(next)
        }
        if (run.length >= 2) {
          items.push({
            events: run,
            keyId: `consultation-group:${current.occurredAt}:${current.reference}:${index}`,
            kind: 'consultation-group',
            turns: run.map(event => ({ event, turn: builtLookup.turnsByRef.get(event.reference) })),
          })
          continue
        }
      }
      items.push({
        event: current,
        keyId: `${current.occurredAt}:${current.reference}:${current.kind}:${index}`,
        kind: 'single',
      })
    }

    return {
      displayItems: items,
      draftDeletionEvents: drafts,
      lookup: builtLookup,
      multiDay: days.size > 1,
    }
  }, [detail])

  const visibleDisplayItems = useMemo(() => {
    if (!showDomainFilters || domainFilter === 'all') return displayItems
    return displayItems.filter(item => {
      if (item.kind === 'consultation-group') return domainFilter === 'consultation'
      return eventDomain(item.event.kind) === domainFilter
    })
  }, [displayItems, domainFilter, showDomainFilters])

  const domainOptions: readonly { readonly id: TimelineDomainFilter; readonly label: string }[] = [
    { id: 'all', label: zh ? `全部 (${displayItems.length})` : `All (${displayItems.length})` },
    { id: 'consultation', label: zh ? '问诊' : 'Consult' },
    { id: 'document', label: zh ? '病历' : 'Record' },
    { id: 'diagnosis', label: zh ? '诊断' : 'Diagnosis' },
    { id: 'diagnostics', label: zh ? '检验检查' : 'Diagnostics' },
    { id: 'medication', label: zh ? '用药' : 'Medication' },
  ]

  return (
    <section aria-label={messages.completedCaseTimeline} className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Clock3Icon aria-hidden="true" className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">{messages.completedCaseTimeline}</h3>
          <Badge className="tabular-nums" variant="secondary">
            {zh ? `${visibleDisplayItems.length} 个关键节点` : `${visibleDisplayItems.length} milestones`}
          </Badge>
        </div>
        {showDomainFilters ? (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={zh ? '时间线临床域筛选' : 'Timeline domain filters'}>
            {domainOptions.map(option => (
              <Button
                aria-pressed={domainFilter === option.id}
                className="h-6 px-2 text-xs"
                key={option.id}
                onClick={() => setDomainFilter(option.id)}
                size="xs"
                type="button"
                variant={domainFilter === option.id ? 'secondary' : 'ghost'}
              >
                {option.label}
              </Button>
            ))}
          </div>
        ) : null}
      </div>

      <ol className="relative flex min-w-0 flex-col gap-4 border-l pl-5">
        {visibleDisplayItems.map(item => {
          if (item.kind === 'consultation-group') {
            const first = item.events[0]
            const last = item.events.at(-1)
            if (first === undefined || last === undefined) return null
            const firstTurn = item.turns.find(entry => entry.turn !== undefined)?.turn
            const timeRange = formatShortClock(first.occurredAt, locale) === formatShortClock(last.occurredAt, locale)
              ? formatCompactTimestamp(first.occurredAt, locale, multiDay)
              : `${formatCompactTimestamp(first.occurredAt, locale, multiDay)}–${formatShortClock(last.occurredAt, locale)}`
            return (
              <li
                className="relative min-w-0"
                data-timeline-group="consultation"
                data-timeline-reference={first.reference}
                key={item.keyId}
              >
                <span aria-hidden="true" className={cn('absolute top-1.5 -left-[1.56rem] size-2 rounded-full', dotClassByTone.info)} />
                <div className="flex min-w-0 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <time
                      className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground"
                      dateTime={first.occurredAt}
                      title={`${formatFullTimestamp(first.occurredAt, locale)} – ${formatFullTimestamp(last.occurredAt, locale)}`}
                    >
                      {timeRange}
                    </time>
                    <span className="text-sm font-medium">{messages.timeline_consultationRecorded}</span>
                    <Badge className="tabular-nums" variant="secondary">
                      {zh ? `共 ${item.events.length} 条对话` : `${item.events.length} turns`}
                    </Badge>
                  </div>
                  {firstTurn === undefined ? null : (
                    <p className="text-xs text-muted-foreground">
                      {firstTurn.speaker === 'doctor' ? (zh ? '医生：' : 'Doctor: ') : (zh ? '患者：' : 'Patient: ')}
                      {truncateText(firstTurn.messageText, 92)}
                    </p>
                  )}
                  <details className="group rounded-md border bg-muted/20">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                      <span>{zh ? `展开查看全部 ${item.events.length} 条问诊记录` : `Show all ${item.events.length} consultation turns`}</span>
                      <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open:rotate-180" />
                    </summary>
                    <div className="flex flex-col gap-2 border-t px-3 py-2.5">
                      {item.turns.map(({ event, turn }, turnIndex) => (
                        <div className="flex min-w-0 items-baseline gap-2 text-xs" key={`${event.reference}:${turnIndex}`}>
                          <time
                            className="shrink-0 font-mono tabular-nums text-muted-foreground"
                            dateTime={event.occurredAt}
                          >
                            {formatCompactTimestamp(event.occurredAt, locale, multiDay)}
                          </time>
                          <Badge className="shrink-0 px-1.5 py-0 text-xs" variant={turn?.speaker === 'doctor' ? 'secondary' : 'outline'}>
                            {turn?.speaker === 'doctor' ? (zh ? '医生' : 'Doctor') : (zh ? '患者' : 'Patient')}
                          </Badge>
                          <span className="min-w-0 break-words text-foreground/90">
                            {turn?.messageText ?? messages.timeline_consultationRecorded}
                          </span>
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              </li>
            )
          }

          const { event } = item
          const meta = describeEvent(event, detail, lookup, catalog, locale)
          return (
            <li
              className="relative min-w-0"
              data-timeline-reference={event.reference}
              key={item.keyId}
            >
              <span aria-hidden="true" className={cn('absolute top-1.5 -left-[1.56rem] size-2 rounded-full', dotClassByTone[meta.tone])} />
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <time
                    className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground"
                    dateTime={event.occurredAt}
                    title={formatFullTimestamp(event.occurredAt, locale)}
                  >
                    {formatCompactTimestamp(event.occurredAt, locale, multiDay)}
                  </time>
                  <span className={cn('text-sm font-medium', meta.tone === 'muted' && 'text-muted-foreground')}>
                    {messages[timelineMessageKeys[event.kind]]}
                  </span>
                  {meta.subject === undefined ? null : (
                    <span className="text-sm text-foreground/90">· {meta.subject}</span>
                  )}
                  {meta.badge === undefined ? null : (
                    <Badge variant={meta.badge.variant}>{meta.badge.label}</Badge>
                  )}
                </div>
                {meta.detailLines.map((line, lineIndex) => (
                  <p className="break-words text-xs text-muted-foreground" key={`${event.reference}:detail:${lineIndex}`}>
                    {line}
                  </p>
                ))}
                {onSelectReference === undefined ? null : (
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    <Button
                      className="h-5 px-1.5 font-mono text-xs text-info"
                      onClick={() => onSelectReference(event.reference)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {event.reference}
                    </Button>
                    {event.relatedReferences.slice(0, 4).map(ref => (
                      <Button
                        className="h-5 px-1.5 font-mono text-xs text-muted-foreground"
                        key={`${event.reference}:rel:${ref}`}
                        onClick={() => onSelectReference(ref)}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        ↳ {ref}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ol>

      {draftDeletionEvents.length === 0 ? null : (
        <details className="group rounded-md border border-dashed bg-muted/20" data-testid="timeline-draft-actions">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <span>
              {zh
                ? `草稿操作记录（共 ${draftDeletionEvents.length} 条，默认折叠）`
                : `Draft actions (${draftDeletionEvents.length}, collapsed by default)`}
            </span>
            <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open:rotate-180" />
          </summary>
          <div className="flex flex-col gap-1.5 border-t px-3 py-2.5">
            {draftDeletionEvents.map((event, index) => (
              <div
                className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground"
                data-timeline-reference={event.reference}
                key={`${event.reference}:${event.kind}:${index}`}
              >
                <time
                  className="shrink-0 font-mono tabular-nums"
                  dateTime={event.occurredAt}
                  title={formatFullTimestamp(event.occurredAt, locale)}
                >
                  {formatCompactTimestamp(event.occurredAt, locale, multiDay)}
                </time>
                <span>{messages[timelineMessageKeys[event.kind]]}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  )
}
