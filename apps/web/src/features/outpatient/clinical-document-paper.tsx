import { diagnosisGroupItemSchema, type ClinicalChangesetGroupView } from '@clinmesh/contracts/clinical-proposal'
import type {
  ClinicalCatalog,
  ClinicalDocumentContent,
  DiagnosisVerificationStatus,
  DoctorCaseDetail,
  DoctorCompletedCaseDetail,
  SessionContext,
} from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { cn } from '@clinmesh/ui/lib/utils'
import { PrinterIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react'
import { useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import {
  PaperImpressionDiagnosisSection,
  PaperSheetShell,
  PaperVitalsStrip,
  hasLeadingVitalsText,
  resolvePaperPhysicalExamDisplay,
  type PaperMetaGridData,
  type PaperVitalSigns,
} from '../../shell/clinical-document-paper-chrome.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { ClinicalSignPaperMeta } from '../clinical-proposal/index.ts'
import { sortDiagnosesPrimaryFirst } from './diagnosis-role-control.tsx'
import { diagnosisStatusLabel, diagnosisStatusVariant } from './diagnosis-status-label.ts'

export { sortDiagnosesPrimaryFirst }
import { useDiagnosisReferences } from './outpatient-reference-queries.ts'
import { patientAge } from './patient-summary.tsx'
import type { PrevisitImportableField } from './previsit-import-mapper.ts'

export { hasLeadingVitalsText, resolvePaperPhysicalExamDisplay }

export const EMR_PAPER_ZOOM_LEVELS = [70, 80, 90, 100, 110, 125, 150] as const
export type EmrPaperZoomPercent = (typeof EMR_PAPER_ZOOM_LEVELS)[number]
export const DEFAULT_EMR_PAPER_ZOOM: EmrPaperZoomPercent = 100

export function isEmrPaperZoomPercent(value: number): value is EmrPaperZoomPercent {
  return (EMR_PAPER_ZOOM_LEVELS as readonly number[]).includes(value)
}

export function getEmrPaperZoomStyle(zoomPercent: EmrPaperZoomPercent): CSSProperties {
  return { zoom: zoomPercent / 100 }
}

export function printPaperElement(element: HTMLElement | null): void {
  if (!element || typeof window === 'undefined' || typeof window.print !== 'function') return
  element.dataset.printRecord = ''
  try {
    window.print()
  } finally {
    delete element.dataset.printRecord
  }
}

export function ClinicalDocumentZoomControl({
  locale,
  onChange,
  value,
}: {
  locale: WorkspaceLocale
  onChange: (next: EmrPaperZoomPercent) => void
  value: EmrPaperZoomPercent
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const currentIndex = EMR_PAPER_ZOOM_LEVELS.indexOf(value)
  const canZoomOut = currentIndex > 0
  const canZoomIn = currentIndex >= 0 && currentIndex < EMR_PAPER_ZOOM_LEVELS.length - 1

  const handleZoomOut = () => {
    if (!canZoomOut) return
    const next = EMR_PAPER_ZOOM_LEVELS[currentIndex - 1]
    if (next !== undefined) onChange(next)
  }

  const handleZoomIn = () => {
    if (!canZoomIn) return
    const next = EMR_PAPER_ZOOM_LEVELS[currentIndex + 1]
    if (next !== undefined) onChange(next)
  }

  return (
    <div
      aria-label={zh ? '病历缩放控制' : 'Document zoom controls'}
      className="inline-flex items-center"
      data-emr-zoom-control=""
      role="group"
    >
      <Button
        aria-label={zh ? '缩小病历' : 'Zoom out'}
        className="h-6 rounded-r-none border-r-0 px-1.5"
        disabled={!canZoomOut}
        onClick={handleZoomOut}
        size="xs"
        title={zh ? '缩小病历' : 'Zoom out'}
        type="button"
        variant="outline"
      >
        <ZoomOutIcon aria-hidden="true" className="size-3.5" />
      </Button>
      <Select
        onValueChange={next => {
          const parsed = Number(next)
          if (isEmrPaperZoomPercent(parsed)) onChange(parsed)
        }}
        value={String(value)}
      >
        <SelectTrigger
          aria-label={zh ? '病历缩放比例' : 'Document zoom'}
          className="h-6! w-20 rounded-none px-2 font-mono text-xs tabular-nums"
          size="sm"
        >
          <SelectValue>{value}%</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {EMR_PAPER_ZOOM_LEVELS.map(level => (
            <SelectItem className="font-mono text-xs tabular-nums" key={level} value={String(level)}>
              {level}%
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        aria-label={zh ? '放大病历' : 'Zoom in'}
        className="h-6 rounded-l-none border-l-0 px-1.5"
        disabled={!canZoomIn}
        onClick={handleZoomIn}
        size="xs"
        title={zh ? '放大病历' : 'Zoom in'}
        type="button"
        variant="outline"
      >
        <ZoomInIcon aria-hidden="true" className="size-3.5" />
      </Button>
    </div>
  )
}

export interface ClinicalDocumentPaperMeta {
  readonly departmentName?: string | undefined
  readonly hospitalName?: string | undefined
  readonly practitionerName?: string | undefined
  readonly visitTime?: string | undefined
}

export interface ClinicalDocumentPaperPatient {
  readonly birthDate?: string | undefined
  readonly gender?: string | undefined
  readonly identifier?: string | undefined
  readonly name: string
}

export interface PaperDiagnosisEntry {
  readonly catalogItemId: string
  readonly code: string
  readonly display: string
  readonly note?: string | undefined
  readonly role: 'primary' | 'secondary'
  readonly verificationStatus: DiagnosisVerificationStatus
}

export type PresentationVitalSigns = PaperVitalSigns

export function buildOutpatientPaperMeta({
  detail,
  locale,
  session,
}: {
  detail?: Pick<DoctorCaseDetail, 'department' | 'clinicalDocument' | 'consultation' | 'diagnosis'> | undefined
  locale: WorkspaceLocale
  session: SessionContext
}): ClinicalDocumentPaperMeta {
  const activeRole = session.availableRoles.find(role => role.id === session.actor.practitionerRoleId)
  const zh = locale === 'zh-CN'
  return {
    departmentName: detail?.department?.name?.trim()
      || activeRole?.locationName?.trim()
      || (zh ? '心血管内科门诊' : 'Cardiology Outpatient'),
    practitionerName: (activeRole?.practitionerName ?? session.user.name)?.trim()
      || (zh ? '接诊医生' : 'Attending Physician'),
    visitTime: detail?.clinicalDocument?.signed[0]?.signedAt
      ?? detail?.clinicalDocument?.draft?.updatedAt
      ?? detail?.consultation?.turns[0]?.recordedAt
      ?? detail?.diagnosis?.confirmation?.confirmedAt,
  }
}

export function buildClinicalSignPaperMeta({
  detail,
  diagnoses,
  locale,
  messages,
  paperMeta,
}: {
  detail: DoctorCaseDetail
  diagnoses: readonly PaperDiagnosisEntry[]
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  paperMeta: ClinicalDocumentPaperMeta | undefined
}): ClinicalSignPaperMeta {
  const age = patientAge(detail.patient.birthDate)
  const ageText = age === undefined ? undefined : messages.patientAge.replace('{age}', String(age))
  const latestSignedRev = detail.clinicalDocument?.signed.reduce((max, item) => Math.max(max, item.revisionNumber), 0) ?? 0
  return {
    departmentName: paperMeta?.departmentName,
    practitionerName: paperMeta?.practitionerName,
    patientName: detail.patient.name,
    patientGender: messages[`gender_${detail.patient.gender}` as 'gender_male'],
    patientAge: ageText,
    patientIdentifier: detail.patient.identifier,
    registrationNumber: detail.registrationNumber ?? undefined,
    visitKind: resolveVisitKindLabel(detail, messages),
    visitTime: paperMeta?.visitTime === undefined
      ? undefined
      : formatClinicalDateTime(paperMeta.visitTime, locale),
    revisionNumber: latestSignedRev + 1,
    vitalSigns: detail.presentation?.vitalSigns,
    diagnoses: diagnoses.map(entry => ({
      code: entry.code,
      display: entry.display,
      note: entry.note,
      role: entry.role,
      verificationStatusLabel: diagnosisStatusLabel(locale, entry.verificationStatus),
      verificationStatusVariant: diagnosisStatusVariant(entry.verificationStatus),
    })),
  }
}

function parseDiagnosisGroupItems(diagnosisGroup: ClinicalChangesetGroupView | undefined) {
  if (diagnosisGroup === undefined || !Array.isArray(diagnosisGroup.payload.items)) return []
  return diagnosisGroup.payload.items.flatMap(raw => {
    const parsed = diagnosisGroupItemSchema.safeParse(raw)
    return parsed.success ? [parsed.data] : []
  })
}

export function extractPaperDiagnoses(
  detail: DoctorCaseDetail | undefined,
  catalog: ClinicalCatalog['diagnoses'] | undefined,
  locale: WorkspaceLocale,
  diagnosisGroup?: ClinicalChangesetGroupView | undefined,
  referenceById?: ReadonlyMap<string, { readonly code: string; readonly display: string }> | undefined,
  referenceLookupPending = false,
): PaperDiagnosisEntry[] {
  const catalogById = new Map((catalog ?? []).map(item => [item.id, item]))
  const confirmedEntries = detail?.diagnosis?.confirmation?.entries ?? []
  const confirmedById = new Map(confirmedEntries.map(entry => [entry.catalogItemId, entry]))
  const legacyDraftEntries = detail?.diagnosis?.draft?.entries ?? []
  const legacyDraftById = new Map(legacyDraftEntries.map(entry => [entry.catalogItemId, entry]))

  const draftItems = parseDiagnosisGroupItems(diagnosisGroup)
  if (draftItems.length > 0) {
    return sortDiagnosesPrimaryFirst(
      draftItems
        .filter(item => item.verificationStatus !== 'refuted')
        .map(item => {
          const confirmed = confirmedById.get(item.catalogItemId)
          const legacy = legacyDraftById.get(item.catalogItemId)
          const local = catalogById.get(item.catalogItemId)
          const reference = referenceById?.get(item.catalogItemId)
          const resolvedDisplay = confirmed?.display
            ?? legacy?.referenceConcept?.display
            ?? (locale === 'zh-CN' ? local?.nameZh : local?.nameEn)
            ?? local?.nameZh
            ?? reference?.display
          const resolvedCode = confirmed?.code ?? legacy?.referenceConcept?.code ?? local?.code ?? reference?.code
          return {
            catalogItemId: item.catalogItemId,
            code: resolvedCode ?? (referenceLookupPending ? '' : item.catalogItemId),
            display: resolvedDisplay ?? (referenceLookupPending
              ? (locale === 'zh-CN' ? '正在加载诊断名称…' : 'Loading diagnosis…')
              : item.catalogItemId),
            note: item.note,
            role: item.role,
            verificationStatus: item.verificationStatus ?? 'provisional',
          }
        }),
    )
  }

  if (confirmedEntries.length > 0) {
    return sortDiagnosesPrimaryFirst(
      confirmedEntries
        .filter(entry => entry.verificationStatus !== 'refuted')
        .map(entry => ({
          catalogItemId: entry.catalogItemId,
          code: entry.code,
          display: entry.display,
          note: entry.note,
          role: entry.role,
          verificationStatus: entry.verificationStatus ?? 'provisional',
        })),
    )
  }

  if (legacyDraftEntries.length === 0) return []
  return sortDiagnosesPrimaryFirst(
    legacyDraftEntries
      .filter(entry => entry.verificationStatus !== 'refuted')
      .map(entry => {
        const local = catalogById.get(entry.catalogItemId)
        return {
          catalogItemId: entry.catalogItemId,
          code: entry.referenceConcept?.code ?? local?.code ?? entry.catalogItemId,
          display: entry.referenceConcept?.display
            ?? (locale === 'zh-CN' ? local?.nameZh : local?.nameEn)
            ?? local?.nameZh
            ?? entry.catalogItemId,
          note: entry.note,
          role: entry.role,
          verificationStatus: entry.verificationStatus ?? 'provisional',
        }
      }),
  )
}

export function useResolvedPaperDiagnoses(
  detail: DoctorCaseDetail | undefined,
  catalog: ClinicalCatalog['diagnoses'] | undefined,
  locale: WorkspaceLocale,
  diagnosisGroup?: ClinicalChangesetGroupView | undefined,
): PaperDiagnosisEntry[] {
  const unresolvedDiagnosisIds = useMemo(() => {
    const draftItems = parseDiagnosisGroupItems(diagnosisGroup)
    if (draftItems.length === 0) return []
    const knownIds = new Set<string>([
      ...(catalog ?? []).map(item => item.id),
      ...(detail?.diagnosis?.confirmation?.entries ?? []).map(entry => entry.catalogItemId),
      ...(detail?.diagnosis?.draft?.entries ?? [])
        .filter(entry => entry.referenceConcept !== undefined)
        .map(entry => entry.catalogItemId),
    ])
    const missing = new Set<string>()
    for (const item of draftItems) {
      if (!knownIds.has(item.catalogItemId)) missing.add(item.catalogItemId)
    }
    return [...missing].sort()
  }, [catalog, detail?.diagnosis?.confirmation?.entries, detail?.diagnosis?.draft?.entries, diagnosisGroup])
  const { referenceById, isPending: referenceLookupPending } = useDiagnosisReferences(unresolvedDiagnosisIds)
  return useMemo(
    () => extractPaperDiagnoses(detail, catalog, locale, diagnosisGroup, referenceById, referenceLookupPending),
    [catalog, detail, diagnosisGroup, locale, referenceById, referenceLookupPending],
  )
}

export function extractCompletedCasePaperDiagnoses(
  detail: DoctorCompletedCaseDetail | undefined,
): PaperDiagnosisEntry[] {
  const entries = detail?.diagnosis?.entries
  if (entries === undefined || entries.length === 0) return []
  return sortDiagnosesPrimaryFirst(
    entries
      .filter(entry => entry.verificationStatus !== 'refuted')
      .map(entry => ({
        catalogItemId: entry.catalogItemId ?? entry.conditionId,
        code: entry.code,
        display: entry.display,
        note: entry.note,
        role: entry.role,
        verificationStatus: entry.verificationStatus ?? 'provisional',
      })),
  )
}

function resolveVisitKindLabel(
  detail: DoctorCaseDetail | undefined,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  const kind = detail?.clinicalHistory?.visitKind
  if (kind === 'initial') return messages.clinicalVisitInitial
  if (kind === 'follow-up') return messages.clinicalVisitFollowUp
  if (detail?.status === 'first-visit') return messages.clinicalVisitInitial
  if (detail?.status === 'revisit-draft' || detail?.status === 'awaiting-revisit') return messages.clinicalVisitFollowUp
  return '—'
}

function resolveVisitTimeLabel(
  detail: DoctorCaseDetail | undefined,
  paperMeta: ClinicalDocumentPaperMeta | undefined,
  visitTime: string | undefined,
  signedAt: string | undefined,
  locale: WorkspaceLocale,
): string {
  const candidate = visitTime
    ?? paperMeta?.visitTime
    ?? detail?.clinicalDocument?.signed[0]?.signedAt
    ?? detail?.clinicalDocument?.draft?.updatedAt
    ?? detail?.consultation?.turns[0]?.recordedAt
    ?? detail?.diagnosis?.confirmation?.confirmedAt
    ?? signedAt
  if (candidate === undefined || candidate.trim().length === 0) return '—'
  return formatClinicalDateTime(candidate, locale)
}

export interface ClinicalDocumentPaperFrameProps {
  children: ReactNode
  clean?: boolean | undefined
  detail?: DoctorCaseDetail | undefined
  inDialog?: boolean | undefined
  locale: WorkspaceLocale
  messages?: ReturnType<typeof getWorkspaceMessages> | undefined
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  paperRef?: Ref<HTMLElement> | undefined
  patient?: ClinicalDocumentPaperPatient | undefined
  registrationNumber?: string | null | undefined
  revisionNumber?: number | undefined
  signed?: boolean | undefined
  signedAt?: string | undefined
  visitTime?: string | undefined
  zoomPercent?: EmrPaperZoomPercent | undefined
}

export function ClinicalDocumentPaperFrame({
  children,
  clean = false,
  detail,
  inDialog = false,
  locale,
  messages: propMessages,
  paperMeta,
  paperRef,
  patient: propPatient,
  registrationNumber: propRegistrationNumber,
  revisionNumber,
  signed = false,
  signedAt,
  visitTime,
  zoomPercent = DEFAULT_EMR_PAPER_ZOOM,
}: ClinicalDocumentPaperFrameProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = propMessages ?? getWorkspaceMessages(locale)
  const hospitalTitle = paperMeta?.hospitalName?.trim()
    || (zh ? 'ClinMesh 医疗中心' : 'ClinMesh Medical Center')

  const patient = propPatient ?? detail?.patient
  const age = patientAge(patient?.birthDate)
  const genderKey = patient?.gender ? (`gender_${patient.gender}` as 'gender_male') : undefined
  const genderLabel = genderKey !== undefined && genderKey in messages
    ? messages[genderKey]
    : (patient?.gender ?? '—')
  const ageLabel = age === undefined
    ? '—'
    : messages.patientAge.replace('{age}', String(age))
  const registrationNo = (propRegistrationNumber ?? detail?.registrationNumber)?.trim() || '—'
  const patientNo = patient?.identifier?.trim() || '—'
  const visitKindLabel = resolveVisitKindLabel(detail, messages)
  const visitDateLabel = resolveVisitTimeLabel(detail, paperMeta, visitTime, signedAt, locale)
  const departmentLabel = paperMeta?.departmentName?.trim() || '—'
  const practitionerLabel = paperMeta?.practitionerName?.trim() || (zh ? '接诊医师' : 'Attending')
  const formattedSignedAt = signedAt === undefined ? undefined : formatClinicalDateTime(signedAt, locale)
  const effectiveZoom = inDialog ? DEFAULT_EMR_PAPER_ZOOM : zoomPercent

  const meta: PaperMetaGridData | undefined = patient === undefined ? undefined : {
    patientName: patient.name,
    patientGender: genderLabel,
    patientAge: ageLabel,
    registrationNumber: registrationNo,
    patientIdentifier: patientNo,
    visitKind: visitKindLabel,
    visitTime: visitDateLabel,
    departmentName: departmentLabel,
    practitionerName: practitionerLabel,
  }

  return (
    <PaperSheetShell
      clean={clean}
      hospitalTitle={hospitalTitle}
      inDialog={inDialog}
      locale={locale}
      meta={meta}
      paperKind={inDialog ? 'preview' : 'printable'}
      paperRef={paperRef}
      practitionerLabel={practitionerLabel}
      registrationNumber={registrationNo}
      revisionNumber={revisionNumber}
      showCropMarks
      showPageNumber
      signed={signed}
      signedAtLabel={formattedSignedAt}
      signedPaperMarker={signed && clean}
      zoomPercent={effectiveZoom}
      zoomStyle={inDialog ? undefined : getEmrPaperZoomStyle(effectiveZoom)}
    >
      {children}
    </PaperSheetShell>
  )
}

export function ClinicalDocumentPaperVitalsStrip({
  detail,
  locale,
  vitals: propVitals,
}: {
  detail?: DoctorCaseDetail | undefined
  locale: WorkspaceLocale
  vitals?: PresentationVitalSigns | undefined
}): React.JSX.Element | null {
  return <PaperVitalsStrip locale={locale} vitals={propVitals ?? detail?.presentation?.vitalSigns} />
}

export function ClinicalDocumentPaperDiagnosisSection({
  diagnoses,
  locale,
}: {
  diagnoses: readonly PaperDiagnosisEntry[]
  locale: WorkspaceLocale
}): React.JSX.Element | null {
  return (
    <PaperImpressionDiagnosisSection
      diagnoses={diagnoses.map((entry, index) => ({
        key: `${entry.catalogItemId}:${entry.code}:${index}`,
        code: entry.code,
        display: entry.display,
        note: entry.note,
        role: entry.role,
        verificationStatusLabel: diagnosisStatusLabel(locale, entry.verificationStatus),
        verificationStatusVariant: diagnosisStatusVariant(entry.verificationStatus),
      }))}
      locale={locale}
      showEmpty
    />
  )
}

export function ClinicalDocumentPaperContentBody({
  content,
  detail,
  diagnoses,
  locale,
  messages,
  showEmptyDiagnosis = false,
  verifiedImportedFields,
}: {
  content: ClinicalDocumentContent | { readonly assessment: string; readonly plan: string }
  detail?: DoctorCaseDetail | undefined
  diagnoses?: readonly PaperDiagnosisEntry[] | undefined
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  showEmptyDiagnosis?: boolean | undefined
  verifiedImportedFields?: ReadonlySet<PrevisitImportableField> | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  if ('plan' in content) {
    const legacyRows: ReadonlyArray<readonly [string, string, string]> = [
      ['assessment', messages.assessment, content.assessment],
      ['plan', messages.clinicalPlan, content.plan],
    ]
    return (
      <>
        {legacyRows.map(([key, label, value]) => (
          <div className="cm-emr-row" data-clinical-document-field={key} key={key}>
            <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
              <span className="cm-emr-label-col">
                <span>{label}</span>
                <span aria-hidden="true">{zh ? '：' : ': '}</span>
              </span>
              <p className={cn('min-w-0 flex-1 whitespace-pre-wrap break-words', !value.trim() && 'text-muted-foreground')}>
                {value.trim() ? value : messages.clinicalHistoryNotRecorded}
              </p>
            </div>
          </div>
        ))}
      </>
    )
  }

  const leadingFields = ['chiefComplaint', 'historyOfPresentIllness', 'priorMedicalHistory', 'familyHistory', 'allergyHistory'] as const
  const reproductiveFields = ['menstrualHistory', 'obstetricHistory'] as const
  const examFields = ['physicalExamination', 'auxiliaryExamination'] as const
  const conclusionFields = ['assessment', 'disposition', 'followUp'] as const

  const renderField = (field: keyof ClinicalDocumentContent) => {
    const value = content[field]
    if (value === undefined) return null
    if ((field === 'menstrualHistory' || field === 'obstetricHistory') && !value.trim()) return null
    const examDisplay = field === 'physicalExamination'
      ? resolvePaperPhysicalExamDisplay(value, detail?.presentation?.vitalSigns)
      : { bodyText: value, showVitalsStrip: false }
    const showBodyParagraph = examDisplay.bodyText.trim().length > 0 || !examDisplay.showVitalsStrip
    const verifiedImport = verifiedImportedFields?.has(field as PrevisitImportableField) === true
    return (
      <div className="cm-emr-row" data-clinical-document-field={field} key={field}>
        <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
          <span className="cm-emr-label-col">
            <span>{messages[field]}</span>
            <span aria-hidden="true">{zh ? '：' : ': '}</span>
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {verifiedImport ? (
              <div className="cm-emr-print-hide flex items-center gap-1.5 font-sans">
                <Badge
                  variant="outline"
                  data-previsit-import-field-status="doctor-verified-signed"
                  className="px-1.5 py-0 text-[10px] font-normal"
                >
                  {zh ? '医生已核验签署' : 'Verified & signed'}
                </Badge>
              </div>
            ) : null}
            {examDisplay.showVitalsStrip ? <ClinicalDocumentPaperVitalsStrip detail={detail} locale={locale} /> : null}
            {showBodyParagraph ? (
              <p className={cn('whitespace-pre-wrap break-words', !examDisplay.bodyText.trim() && 'text-muted-foreground')}>
                {examDisplay.bodyText.trim() ? examDisplay.bodyText : messages.clinicalHistoryNotRecorded}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  const hasVisibleReproductive = Boolean(content.menstrualHistory?.trim() || content.obstetricHistory?.trim())
  const shouldShowDiagnosis = (diagnoses !== undefined && diagnoses.length > 0) || showEmptyDiagnosis

  return (
    <>
      {leadingFields.map(renderField)}
      {hasVisibleReproductive ? (
        <div className="cm-emr-repro-grid grid grid-cols-1 gap-2 @min-[540px]/emr-paper:grid-cols-2">
          {reproductiveFields.map(renderField)}
        </div>
      ) : null}
      {examFields.map(renderField)}
      {shouldShowDiagnosis ? (
        <ClinicalDocumentPaperDiagnosisSection diagnoses={diagnoses ?? []} locale={locale} />
      ) : null}
      {conclusionFields.map(renderField)}
    </>
  )
}

export interface ClinicalDocumentPaperProps {
  children: ReactNode
  detail?: DoctorCaseDetail | undefined
  locale: WorkspaceLocale
  messages?: ReturnType<typeof getWorkspaceMessages> | undefined
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  patient?: ClinicalDocumentPaperPatient | undefined
  printable?: boolean | undefined
  registrationNumber?: string | null | undefined
  revisionNumber?: number | undefined
  signed?: boolean | undefined
  signedAt?: string | undefined
  visitTime?: string | undefined
}

export function ClinicalDocumentPaper({
  children,
  detail,
  locale,
  messages,
  paperMeta,
  patient,
  printable = true,
  registrationNumber,
  revisionNumber,
  signed = true,
  signedAt,
  visitTime,
}: ClinicalDocumentPaperProps): React.JSX.Element {
  const [percent, setPercent] = useState<EmrPaperZoomPercent>(DEFAULT_EMR_PAPER_ZOOM)
  const paperRef = useRef<HTMLElement>(null)
  const zh = locale === 'zh-CN'

  return (
    <div className="min-w-0 space-y-2">
      <div className="cm-emr-print-hide flex flex-wrap items-center justify-end gap-2">
        <ClinicalDocumentZoomControl locale={locale} onChange={setPercent} value={percent} />
        {printable ? (
          <Button onClick={() => printPaperElement(paperRef.current)} size="xs" type="button" variant="outline">
            <PrinterIcon aria-hidden="true" data-icon="inline-start" />
            {zh ? '打印病历' : 'Print record'}
          </Button>
        ) : null}
      </div>
      <div className="cm-emr-stage">
        <ClinicalDocumentPaperFrame
          clean
          detail={detail}
          locale={locale}
          messages={messages}
          paperMeta={paperMeta}
          paperRef={paperRef}
          patient={patient}
          registrationNumber={registrationNumber}
          revisionNumber={revisionNumber}
          signed={signed}
          signedAt={signedAt}
          visitTime={visitTime}
          zoomPercent={percent}
        >
          {children}
        </ClinicalDocumentPaperFrame>
      </div>
    </div>
  )
}
