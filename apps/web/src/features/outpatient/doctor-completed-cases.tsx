import { clinicalConclusion } from './report-conclusion.ts'
import { EncounterReviewEntry } from './encounter-review-entry.tsx'
import { ClinicalDocumentPaper } from './clinical-document-paper.tsx'
import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import {
  type ClinicalCatalog,
  type DoctorCompletedCaseDetail,
  type DoctorCompletedCaseTimelineEvent,
  type SessionContext,
} from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Separator } from '@clinmesh/ui/components/separator'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { useQuery } from '@tanstack/react-query'
import {
  CircleAlertIcon,
  Clock3Icon,
  FileClockIcon,
  FilePenLineIcon,
  FilterXIcon,
  FlaskConicalIcon,
  LibraryBigIcon,
  RotateCcwIcon,
  SearchIcon,
} from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { DownstreamReturnPanel, readClinicalChangeset } from '../clinical-proposal/index.ts'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import { DiseasePackPopover } from '../cds/index.ts'
import {
  getClinicalCatalog,
  getDoctorCompletedCase,
  getDoctorCompletedCases,
  type DoctorCompletedCaseFilters,
} from '../../shell/api-client.ts'
import { resolveMedicationDisplayMeta } from './medication-display.ts'
import { ExaminationReportText, investigationStatusLabels } from '../diagnostics/index.ts'
import { ImagingRequestList, useImagingViewState } from './imaging-page.tsx'
import { PathologyRequestList } from './pathology-page.tsx'
import { DoctorWorkspaceLayout } from './responsive-layout.tsx'
import { PaginationControls } from '../../shell/pagination-controls.tsx'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import {
  getWorkspaceMessages,
  type WorkspaceLocale,
  type WorkspaceMessageKey,
} from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { WorkspaceHeaderPatient } from '../../shell/workspace-card-layout.tsx'
import { completedDownstreamKey } from './workspace-events.ts'
import { ClosureActions } from './closure-actions.tsx'

interface DoctorCompletedCaseLibraryProps {
  initialSelectedCaseId?: string | undefined
  onActiveCaseChange?: (caseId: string | undefined) => void
  navigation: ReactNode
  locale: WorkspaceLocale
  onOpenCorrection: (caseId: string, target: CompletedCaseCorrectionTarget) => void
  session: SessionContext
}

export type CompletedCaseCorrectionTarget =
  | 'clinical-document'
  | 'laboratory'
  | 'medication-conclusion'

interface FilterFormState {
  completedFrom: string
  completedTo: string
  diagnosisCatalogItemId: string
  patientId: string
}

type CompletedPrescription = NonNullable<
  NonNullable<DoctorCompletedCaseDetail['medicationConclusion']>['prescription']
>
type CompletedLaboratoryReport = NonNullable<
  DoctorCompletedCaseDetail['laboratoryRequests'][number]['report']
>

const allDiagnoses = '__all_diagnoses__'
const emptyFilters: FilterFormState = {
  completedFrom: '',
  completedTo: '',
  diagnosisCatalogItemId: allDiagnoses,
  patientId: '',
}

const timelineMessageKeys = {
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

const prescriptionStatusMessageKeys = {
  dispensed: 'prescriptionStatus_dispensed',
  paid: 'prescriptionStatus_paid',
  returned: 'prescriptionStatus_returned',
  signed: 'prescriptionStatus_signed',
  withdrawn: 'prescriptionStatus_withdrawn',
} satisfies Record<CompletedPrescription['status'], WorkspaceMessageKey>

const dateTimeFormatters = {
  'en-US': new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }),
} satisfies Record<WorkspaceLocale, Intl.DateTimeFormat>

function submittedFilters(form: FilterFormState): DoctorCompletedCaseFilters {
  const patientId = form.patientId.trim()
  return {
    ...(form.completedFrom === '' ? {} : { completedFrom: form.completedFrom }),
    ...(form.completedTo === '' ? {} : { completedTo: form.completedTo }),
    ...(form.diagnosisCatalogItemId === allDiagnoses
      ? {}
      : { diagnosisCatalogItemId: form.diagnosisCatalogItemId }),
    ...(patientId === '' ? {} : { patientId }),
  }
}

function sameFilters(left: DoctorCompletedCaseFilters, right: DoctorCompletedCaseFilters): boolean {
  return left.completedFrom === right.completedFrom
    && left.completedTo === right.completedTo
    && left.diagnosisCatalogItemId === right.diagnosisCatalogItemId
    && left.patientId === right.patientId
}

function formatDateTime(value: string, locale: WorkspaceLocale): string {
  return dateTimeFormatters[locale].format(new Date(value))
}

export function DoctorCompletedCaseLibrary({
  initialSelectedCaseId,
  onActiveCaseChange,
  navigation,
  locale,
  onOpenCorrection,
  session,
}: DoctorCompletedCaseLibraryProps): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const scope = [session.actor.workspaceId, session.actor.epoch, session.actor.actorId, session.actor.practitionerRoleId] as const
  const [draftFilters, setDraftFilters] = useState<FilterFormState>(emptyFilters)
  const [filters, setFilters] = useState<DoctorCompletedCaseFilters>({})
  const [page, setPage] = useState(1)
  const [selectedCaseId, setSelectedCaseId] = useState<string | undefined>(initialSelectedCaseId)
  useEffect(() => onActiveCaseChange?.(selectedCaseId), [onActiveCaseChange, selectedCaseId])
  const catalog = useQuery({
    queryFn: ({ signal }) => getClinicalCatalog(signal),
    queryKey: ['clinical-catalog', ...scope],
  })
  const cases = useQuery({
    queryFn: ({ signal }) => getDoctorCompletedCases(filters, signal, page),
    queryKey: ['doctor-completed-cases', ...scope, filters, page],
  })
  useEffect(() => {
    if (
      selectedCaseId === undefined
      || !cases.isSuccess
      || cases.data.total > cases.data.pageSize
    ) {
      return
    }
    if (!cases.data.items.some(item => item.caseId === selectedCaseId)) {
      setSelectedCaseId(undefined)
    }
  }, [cases.data, cases.isSuccess, selectedCaseId])
  const detail = useQuery({
    enabled: selectedCaseId !== undefined,
    queryFn: ({ signal }) => getDoctorCompletedCase(selectedCaseId ?? '', signal),
    queryKey: ['doctor-completed-case', ...scope, selectedCaseId],
  })
  const diagnosisItems = [{ label: messages.allDiagnoses, value: allDiagnoses }, ...(
    catalog.data?.diagnoses.map(item => ({
      label: `${locale === 'zh-CN' ? item.nameZh : item.nameEn} · ${item.code}`,
      value: item.id,
    })) ?? []
  )]

  const search = (nextFilters: DoctorCompletedCaseFilters) => {
    setPage(1)
    setSelectedCaseId(undefined)
    if (page === 1 && sameFilters(filters, nextFilters)) {
      void cases.refetch()
      return
    }
    setFilters(nextFilters)
  }

  const applyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    search(submittedFilters(draftFilters))
  }

  const resetFilters = () => {
    setDraftFilters(emptyFilters)
    search({})
  }

  return (
    <DoctorWorkspaceLayout locale={locale} flowState={detail.data === undefined || detail.isError ? {} : { consultation: 'completed' }}
      selectedCaseId={selectedCaseId} queueLabel={messages.consultationQueue} detailLabel={messages.completedCaseDetail} queue={showDetail => (
        <aside aria-label={messages.consultationQueue} className="flex min-w-0 flex-col gap-2">
          <div className="border-b pb-2">{navigation}</div>

          <section aria-labelledby="completed-case-list-heading" className="flex min-w-0 flex-col gap-3">
            <div className="sr-only">
              <h2 className="text-base font-semibold" id="completed-case-list-heading">
                {messages.doctorCompletedCases}
              </h2>
              <Badge variant="secondary">{cases.data?.total ?? 0}</Badge>
            </div>
            {catalog.isError ? (
              <CompletedCaseError
                error={catalog.error}
                fallbackTitle={messages.completedCasesUnavailable}
                messages={messages}
              />
            ) : null}
            {cases.isPending ? <Skeleton className="h-52 w-full" /> : cases.isError ? (
              <CompletedCaseError
                error={cases.error}
                fallbackTitle={messages.completedCasesUnavailable}
                messages={messages}
              />
            ) : cases.data.items.length === 0 ? (
              <Empty className="min-h-52 border">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><LibraryBigIcon aria-hidden="true" /></EmptyMedia>
                  <EmptyTitle>{messages.noCompletedCases}</EmptyTitle>
                  <EmptyDescription>{messages.noCompletedCasesDescription}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ul className="flex flex-col gap-1.5" data-workspace-queue-items>
                {cases.data.items.map(item => (
                  <li key={item.caseId}>
                    <Button
                      aria-label={messages.viewCompletedCase + ' ' + item.patient.name}
                      aria-pressed={selectedCaseId === item.caseId}
                      className="h-auto w-full flex-col items-stretch gap-1 whitespace-normal rounded-lg border px-2.5 py-2 text-left"
                      onClick={() => { setSelectedCaseId(item.caseId); showDetail() }}
                      type="button"
                      variant={selectedCaseId === item.caseId ? 'secondary' : 'ghost'}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="break-words font-semibold text-sm">{item.patient.name}</span>
                        <Badge className="shrink-0 px-1.5 py-0 text-[10px]" variant="secondary">{messages.encounterCompleted}</Badge>
                      </span>
                      <span className="truncate text-xs text-muted-foreground">{item.primaryDiagnosis?.display ?? '-'}</span>
                      <span className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                        <span>{messages.completedAt} {formatDateTime(item.completedAt, locale)}</span>
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {cases.data === undefined || cases.data.total === 0 ? null : (
              <PaginationControls
                messages={messages}
                onPageChange={(nextPage) => {
                  setPage(nextPage)
                  setSelectedCaseId(undefined)
                }}
                page={cases.data.page}
                pageSize={cases.data.pageSize}
                total={cases.data.total}
              />
            )}
          </section>
        </aside>
      )}>
      {detail.isError || detail.data === undefined ? null : <WorkspaceHeaderPatient>{detail.data.patient.name}</WorkspaceHeaderPatient>}
      <section aria-labelledby="completed-case-detail-heading" className="flex h-full min-h-0 min-w-0 flex-col gap-4 overflow-y-auto overscroll-contain p-4">
        <div className="sr-only">
          <h2 className="text-base font-semibold" id="completed-case-detail-heading">
            {messages.completedCaseDetail}
          </h2>
          {detail.data === undefined ? null : <Badge variant="outline">{messages.readOnlyDetail}</Badge>}
        </div>
        <form aria-label={messages.completedCaseFilters} className="rounded-lg border bg-card p-3" onSubmit={applyFilters}>
          <FieldSet>
            <FieldLegend className="sr-only">{messages.completedCaseFilters}</FieldLegend>
            <FieldGroup className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field>
                <FieldLabel htmlFor="completed-case-patient-id">{messages.completedPatientId}</FieldLabel>
                <Input
                  autoComplete="off"
                  id="completed-case-patient-id"
                  onChange={event => setDraftFilters(current => ({
                    ...current,
                    patientId: event.target.value,
                  }))}
                  value={draftFilters.patientId}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="completed-case-diagnosis">{messages.completedDiagnosis}</FieldLabel>
                <WorkspaceSelect
                  id="completed-case-diagnosis"
                  items={diagnosisItems}
                  onValueChange={value => setDraftFilters(current => ({
                    ...current,
                    diagnosisCatalogItemId: value ?? allDiagnoses,
                  }))}
                  value={draftFilters.diagnosisCatalogItemId}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="completed-case-from">{messages.completedFrom}</FieldLabel>
                <Input
                  autoComplete="off"
                  id="completed-case-from"
                  inputMode="numeric"
                  onChange={event => setDraftFilters(current => ({
                    ...current,
                    completedFrom: event.target.value,
                  }))}
                  placeholder="YYYY-MM-DD"
                  value={draftFilters.completedFrom}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="completed-case-to">{messages.completedTo}</FieldLabel>
                <Input
                  autoComplete="off"
                  id="completed-case-to"
                  inputMode="numeric"
                  onChange={event => setDraftFilters(current => ({
                    ...current,
                    completedTo: event.target.value,
                  }))}
                  placeholder="YYYY-MM-DD"
                  value={draftFilters.completedTo}
                />
              </Field>
            </FieldGroup>
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={resetFilters} size="sm" type="button" variant="outline">
                <FilterXIcon data-icon="inline-start" />
                {messages.resetCompletedCaseFilters}
              </Button>
              <Button size="sm" type="submit" variant="outline">
                <SearchIcon data-icon="inline-start" />
                {messages.searchCompletedCases}
              </Button>
            </div>
          </FieldSet>
        </form>
        {detail.isPending && selectedCaseId !== undefined ? <Skeleton className="h-72 w-full" /> : detail.isError ? (
          <CompletedCaseError
            error={detail.error}
            fallbackTitle={messages.completedCasesUnavailable}
            messages={messages}
          />
        ) : detail.data === undefined ? (
          <Empty className="min-h-52 border">
            <EmptyHeader>
              <EmptyMedia variant="icon"><FileClockIcon aria-hidden="true" /></EmptyMedia>
              <EmptyTitle>{messages.selectCompletedCase}</EmptyTitle>
              <EmptyDescription>{messages.selectCompletedCaseDescription}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <CompletedCaseDetailView
            canCorrectReports={session.availableRoles.some(
              role => role.code === 'administrator',
            )}
            catalog={catalog.data}
            detail={detail.data}
            locale={locale}
            onImagingChanged={() => detail.refetch()}
            onOpenCorrection={onOpenCorrection}
            scope={scope}
            session={session}
          />
        )}
      </section>
    </DoctorWorkspaceLayout>
  )
}

function CompletedCaseError({ error, fallbackTitle, messages }: {
  error: Error
  fallbackTitle: string
  messages: ReturnType<typeof getWorkspaceMessages>
}): React.JSX.Element {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{getWorkspaceErrorTitle(error, messages, fallbackTitle)}</AlertTitle>
      <AlertDescription>{getWorkspaceErrorMessage(error, messages)}</AlertDescription>
    </Alert>
  )
}

function CompletedCaseDetailView({ canCorrectReports, catalog, detail, locale, onImagingChanged, onOpenCorrection, scope, session }: {
  canCorrectReports: boolean
  catalog?: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  onImagingChanged: () => Promise<unknown>
  onOpenCorrection: (caseId: string, target: CompletedCaseCorrectionTarget) => void
  scope: unknown
  session: SessionContext
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const proposalEnabled = useModuleEnabled('clinical-proposal', session)
  const downstream = useQuery({ queryKey: completedDownstreamKey(session.user.id, session.actor, detail.caseId), enabled: proposalEnabled,
    queryFn: ({ signal }) => readClinicalChangeset('outpatient', detail.caseId, signal), retry: false })
  const imagingView = useImagingViewState(detail.caseId)
  const root = useRef<HTMLDivElement>(null)
  const zh = locale === 'zh-CN'
  const sections = [
    ['diagnosis', messages.diagnosis], ['medication', messages.medicationConclusion],
    ['record', zh ? '病历' : 'Record'], ['reports', messages.laboratoryAndExamination],
    ['consultation', zh ? '问诊' : 'Consultation'], ['timeline', zh ? '时间线' : 'Timeline'],
  ] as const
  const [selectedVersion, setSelectedVersion] = useState<string>()
  const versions = detail.clinicalDocuments.toSorted((a, b) => b.revisionNumber - a.revisionNumber)
  const printVersion = versions.find(doc => doc.compositionId === selectedVersion) ?? versions[0]
  const hasCorrectableClinicalDocument = detail.clinicalDocuments.some(
    document => document.correctionSupported,
  )
  const hasCorrectableLaboratoryReport = detail.laboratoryRequests.some(
    request => request.correctionSupported
      && (request.report !== undefined || request.previousReports.length > 0),
  )
  const hasWithdrawablePrescription = detail.medicationConclusion?.prescription
    ?.withdrawalSupported === true
  return (
    <div ref={root} className="@container flex min-w-0 flex-col gap-5">
      <nav aria-label={zh ? '病例目录' : 'Case sections'} className="sticky top-0 z-10 flex flex-wrap gap-1 border-b bg-card py-1 shadow-xs">
        {sections.map(([anchor, label]) => <Button key={anchor} size="xs" variant="ghost" type="button" onClick={() => {
          root.current?.querySelector(`[data-case-anchor="${anchor}"]`)?.scrollIntoView({ block: 'start' })
        }}>{label}</Button>)}
      </nav>
      <DownstreamReturnPanel groups={downstream.data?.changeset?.groups ?? []} locale={locale} readOnly />
      <dl className="grid gap-x-6 gap-y-3 text-sm @sm:grid-cols-2 @2xl:grid-cols-3">
        <Fact label={messages.patient} value={detail.patient.name} />
        <Fact label={messages.birthDate} value={detail.patient.birthDate ?? '—'} />
        <Fact label={messages.completedAt} value={formatDateTime(detail.completedAt, locale)} />
        <Fact label={messages.status} value={messages.encounterCompleted} />
      </dl>

      <div className="flex flex-wrap items-center gap-2">
        <EncounterReviewEntry caseId={detail.caseId} locale={locale} patientName={detail.patient.name} />
        <ClosureActions completedCaseId={detail.caseId} session={session} locale={locale} patientId={detail.patient.id} encounterId={detail.encounter.id}
          requests={[...detail.laboratoryRequests, ...detail.examinationRequests, ...detail.imagingRequests, ...detail.pathologyRequests]} />
        <DiseasePackPopover asOf={detail.completedAt} canWrite={false} chipClassName="h-6 gap-1 rounded-md px-2 text-xs font-normal"
          locale={locale} scope={scope} target={{ caseId: detail.caseId, kind: 'outpatient' }} />
      </div>

      {(hasCorrectableClinicalDocument || (hasCorrectableLaboratoryReport && canCorrectReports) || hasWithdrawablePrescription) &&
        <details className="ml-auto" key={detail.caseId}>
          <summary className="cursor-pointer text-sm text-muted-foreground">{zh ? '后续操作' : 'Follow-up actions'}</summary>
          <div className="mt-2 flex flex-wrap justify-end gap-2">
        {hasCorrectableClinicalDocument ? (
          <Button
            onClick={() => onOpenCorrection(detail.caseId, 'clinical-document')}
            size="sm"
            type="button"
            variant="outline"
          >
            <FilePenLineIcon data-icon="inline-start" />
            {messages.openClinicalDocumentCorrection}
          </Button>
        ) : null}
        {hasCorrectableLaboratoryReport && canCorrectReports ? (
          <Button
            onClick={() => onOpenCorrection(detail.caseId, 'laboratory')}
            size="sm"
            type="button"
            variant="outline"
          >
            <FlaskConicalIcon data-icon="inline-start" />
            {messages.openLaboratoryReportCorrection}
          </Button>
        ) : null}
        {hasWithdrawablePrescription ? (
          <Button
            onClick={() => onOpenCorrection(detail.caseId, 'medication-conclusion')}
            size="sm"
            type="button"
            variant="outline"
          >
            <RotateCcwIcon data-icon="inline-start" />
            {messages.withdrawPrescription}
          </Button>
        ) : null}
          </div>
        </details>}

      <Separator />

      <CompletedCaseSection anchor="diagnosis" heading={messages.diagnosisRecord}>
        {detail.diagnosis === undefined ? (
          <p className="text-sm text-muted-foreground">{messages.noDiagnosisConfirmation}</p>
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <div className="min-w-0 overflow-x-auto">
              <Table className="min-w-[36rem]">
                <TableHeader>
                  <TableRow>
                    <TableHead>{messages.diagnosisRole}</TableHead>
                    <TableHead>{messages.diagnosisDisplay}</TableHead>
                    <TableHead>{messages.diagnosisNote}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.diagnosis.entries.map(entry => (
                    <TableRow key={entry.conditionId}>
                      <TableCell>{entry.role === 'primary' ? messages.primaryDiagnosis : messages.secondaryDiagnosis}</TableCell>
                      <TableCell className="whitespace-normal break-words">{entry.display}</TableCell>
                      <TableCell className="whitespace-normal break-words">{entry.note ?? '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <span className="text-xs text-muted-foreground">
              {messages.diagnosisConfirmedAt} {formatDateTime(detail.diagnosis.confirmedAt, locale)}
            </span>
          </div>
        )}
      </CompletedCaseSection>

      <CompletedCaseSection anchor="medication" heading={messages.medicationConclusion}>
        <MedicationConclusion catalog={catalog} detail={detail} locale={locale} />
      </CompletedCaseSection>

      <CompletedCaseSection anchor="record" heading={messages.structuredClinicalDocument}>
        {detail.clinicalDocuments.length === 0 ? (
          <p className="text-sm text-muted-foreground">{messages.noSignedClinicalDocuments}</p>
        ) : (
          <ol className="flex flex-col gap-5">
            {versions.map(document => (
              <li className="flex min-w-0 flex-col gap-3 border-b pb-5 last:border-b-0 last:pb-0" data-composition-id={document.compositionId} key={document.compositionId}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge variant="secondary">
                    <span>{locale === 'zh-CN' ? `第 ${document.revisionNumber} 次签署` : `${messages.documentVersion} ${document.revisionNumber}`}</span>
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {messages.signedAt} {formatDateTime(document.signedAt, locale)}
                  </span>
                </div>
                {document.revisionReason === undefined ? null : (
                  <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                    <span className="font-medium">{messages.revisionReason}: </span>
                    {document.revisionReason}
                  </p>
                )}
                {versions.length > 1 && <div className="flex justify-end">
                  <Button type="button" size="xs" variant="ghost" aria-pressed={printVersion === document}
                    onClick={() => setSelectedVersion(document.compositionId)}>
                    {printVersion === document ? (zh ? '已选打印版次' : 'Selected version') : (zh ? '选择此版' : 'Select version')}
                  </Button>
                </div>}
                <ClinicalDocumentPaper locale={locale} printable={printVersion === document}>
                  <div className="mb-3 hidden flex-wrap justify-between gap-2 border-b pb-2 font-medium print:flex">
                    <span>{detail.patient.name} · {messages.structuredClinicalDocument}</span>
                    <span>{zh ? `第 ${document.revisionNumber} 版` : `v${document.revisionNumber}`} · {formatDateTime(document.signedAt, locale)}</span>
                  </div>
                  <ClinicalDocumentFacts content={document.content} messages={messages} />
                </ClinicalDocumentPaper>
              </li>
            ))}
          </ol>
        )}
      </CompletedCaseSection>

      <div data-case-anchor="reports" className="flex min-w-0 scroll-mt-24 flex-col gap-5">
        {detail.imagingRequests.length === 0 ? null : (
          <CompletedCaseSection heading={locale === 'zh-CN' ? '放射检查' : 'Imaging'}>
            <ImagingRequestList
              actions={{ canCorrect: canCorrectReports, onChanged: onImagingChanged, session, view: imagingView }}
              locale={locale}
              readOnly
              requests={detail.imagingRequests}
            />
          </CompletedCaseSection>
        )}

        {detail.examinationRequests.length === 0 ? null : (
          <CompletedCaseSection heading={locale === 'zh-CN' ? '功能检查' : 'Functional examination'}>
            <ol className="flex flex-col gap-4">
              {detail.examinationRequests.map(request => (
                <li className="flex min-w-0 flex-col gap-2 rounded-lg border p-3" key={request.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium">{request.service.name}</span>
                    <Badge variant="outline">
                      {investigationStatusLabels[request.status][locale === 'zh-CN' ? 0 : 1]}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">{request.indication}</p>
                  {request.report === undefined ? null : <ExaminationReportText outpatient locale={locale} report={request.report} />}
                  {request.previousReports.length === 0 ? null : (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-xs text-muted-foreground">
                        {locale === 'zh-CN'
                          ? `历史报告 · ${request.previousReports.length}`
                          : `Earlier reports · ${request.previousReports.length}`}
                      </summary>
                      <div className="mt-2 flex flex-col gap-3 border-t pt-2">
                        {request.previousReports.map(previous => (
                          <ExaminationReportText outpatient key={previous.diagnosticReportId} locale={locale} report={previous} />
                        ))}
                      </div>
                    </details>
                  )}
                </li>
              ))}
            </ol>
          </CompletedCaseSection>
        )}

        {detail.pathologyRequests.length === 0 ? null : (
          <CompletedCaseSection heading={locale === 'zh-CN' ? '病理会诊' : 'Pathology consultation'}>
            <PathologyRequestList
              actions={{ canCorrect: canCorrectReports, onChanged: onImagingChanged, session, view: imagingView }}
              locale={locale}
              readOnly
              requests={detail.pathologyRequests}
            />
          </CompletedCaseSection>
        )}

        <CompletedCaseSection heading={messages.laboratoryOrder}>
          {detail.laboratoryRequests.length === 0 ? (
            <p className="text-sm text-muted-foreground">{messages.noLaboratoryRequests}</p>
          ) : (
            <ol className="flex flex-col gap-5">
              {detail.laboratoryRequests.map(request => (
                <li className="flex min-w-0 flex-col gap-3 border-b pb-5 last:border-b-0 last:pb-0" key={request.id}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">
                      {catalog?.laboratory.find(item => item.id === request.catalogItemId)?.[
                        locale === 'zh-CN' ? 'nameZh' : 'nameEn'
                      ] ?? request.catalogDisplay ?? request.catalogItemId ?? '—'}
                    </span>
                    <Badge variant="outline">{investigationStatusLabels[request.status][locale === 'zh-CN' ? 0 : 1]}</Badge>
                  </div>
                  {request.previousReports.map(report => (
                    <LaboratoryReportView current={false} key={report.diagnosticReportId} locale={locale} report={report} />
                  ))}
                  {request.report === undefined ? null : (
                    <LaboratoryReportView current locale={locale} report={request.report} />
                  )}
                </li>
              ))}
            </ol>
          )}
        </CompletedCaseSection>
      </div>

      <CompletedCaseSection anchor="consultation" heading={messages.consultationRecord}>
        {detail.consultation === undefined || detail.consultation.turns.length === 0 ? (
          <p className="text-sm text-muted-foreground">{messages.noConsultationHistory}</p>
        ) : (
          <ol className="flex flex-col gap-4">
            {detail.consultation.turns.map(record => (
              <li className="min-w-0 border-l-2 border-primary/30 pl-4" key={record.id}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium">{record.speaker === 'doctor' ? messages.doctorQuestion : detail.patient.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {zh ? '记录 ' : 'Recorded '}{formatDateTime(record.recordedAt, locale)}
                  </span>
                </div>
                <p className="mt-2 whitespace-pre-wrap break-words text-sm">{record.messageText}</p>
              </li>
            ))}
          </ol>
        )}
      </CompletedCaseSection>

      <section data-case-anchor="timeline" aria-label={messages.completedCaseTimeline} className="flex min-w-0 scroll-mt-24 flex-col gap-4">
        <div className="flex items-center gap-2">
          <Clock3Icon aria-hidden="true" className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">{messages.completedCaseTimeline}</h3>
        </div>
        <ol className="relative flex min-w-0 flex-col gap-5 border-l pl-5">
          {detail.timeline.map((event, index) => (
            <li className="relative min-w-0" data-timeline-reference={event.reference} key={`${event.reference}:${event.kind}:${index}`}>
              <span className="absolute top-1.5 -left-[1.56rem] size-2 rounded-full bg-primary" />
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium">{messages[timelineMessageKeys[event.kind]]}</span>
                  <time className="text-xs text-muted-foreground" dateTime={event.occurredAt}>
                    {formatDateTime(event.occurredAt, locale)}
                  </time>
                </div>
              </div>
            </li>
          ))}
        </ol>
      </section>
    </div>
  )
}

function CompletedCaseSection({ anchor, children, heading }: {
  anchor?: string
  children: React.ReactNode
  heading: string
}): React.JSX.Element {
  return (
    <section data-case-anchor={anchor} className="flex min-w-0 scroll-mt-24 flex-col gap-4 border-b pb-5">
      <h3 className="text-sm font-semibold">{heading}</h3>
      {children}
    </section>
  )
}

function Fact({ label, mono = false, value }: {
  label: string
  mono?: boolean
  value: string
}): React.JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`${mono ? 'break-all font-mono text-xs' : 'break-words font-medium'} mt-1`}>{value}</dd>
    </div>
  )
}

function ClinicalDocumentFacts({ content, messages }: {
  content: DoctorCompletedCaseDetail['clinicalDocuments'][number]['content']
  messages: ReturnType<typeof getWorkspaceMessages>
}): React.JSX.Element {
  const facts: Array<[label: string, value: string | undefined]> = 'plan' in content
    ? [
      [messages.assessment, content.assessment],
      [messages.clinicalPlan, content.plan],
    ]
    : [
      [messages.chiefComplaint, content.chiefComplaint],
      [messages.historyOfPresentIllness, content.historyOfPresentIllness],
      [messages.familyHistory, content.familyHistory],
      [messages.allergyHistory, content.allergyHistory],
      [messages.menstrualHistory, content.menstrualHistory || undefined],
      [messages.obstetricHistory, content.obstetricHistory || undefined],
      [messages.physicalExamination, content.physicalExamination],
      [messages.assessment, content.assessment],
      [messages.disposition, content.disposition],
      [messages.followUp, content.followUp],
    ]
  return (
    <dl className="grid gap-x-5 gap-y-3 sm:grid-cols-2">
      {facts.map(([label, value]) => value === undefined ? null : (
        <div className="min-w-0" key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="mt-1 whitespace-pre-wrap break-words text-sm">{value || messages.clinicalHistoryNotRecorded}</dd>
        </div>
      ))}
    </dl>
  )
}

function LaboratoryReportView({ current, locale, report }: {
  current: boolean
  locale: WorkspaceLocale
  report: CompletedLaboratoryReport
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const versionLabel = (
    current
      ? messages.laboratoryReportCurrentVersion
      : messages.laboratoryReportReplacedVersion
  ).replace('{version}', report.revisionNumber.toLocaleString(locale))
  const displayVersionLabel = locale === 'zh-CN'
    ? (current ? '当前报告' : `已更正 · 第 ${report.revisionNumber.toLocaleString(locale)} 次报告`)
    : versionLabel
  return (
    <section className="flex min-w-0 flex-col gap-3 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={current ? 'secondary' : 'outline'}>
          <span>{displayVersionLabel}</span>
        </Badge>
        {report.acknowledgement === undefined ? null : (
          <Badge variant="success">{messages.laboratoryReportAcknowledged}</Badge>
        )}
      </div>
      {report.revisionReason === undefined ? null : (
        <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
          <span className="font-medium">{messages.laboratoryReportRevisionReason}: </span>
          {report.revisionReason}
        </p>
      )}
      <p className="whitespace-pre-wrap break-words text-sm">
        <span className="font-medium">{messages.laboratoryReportConclusion}: </span>
        {clinicalConclusion(report.conclusion)}
      </p>
      <div className="min-w-0 overflow-x-auto">
        <Table className="min-w-[34rem]">
          <TableHeader>
            <TableRow>
              <TableHead>{messages.laboratoryItem}</TableHead>
              <TableHead>{messages.result}</TableHead>
              <TableHead>{messages.referenceRange}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {report.results.map(result => (
              <TableRow key={result.observationId}>
                <TableCell>{result.display}</TableCell>
                <TableCell>
                  {typeof result.value === 'number'
                    ? result.value.toLocaleString(locale)
                    : String(result.value)}
                  {result.unit === undefined ? null : ` ${result.unit.display}`}
                  {result.interpretation === undefined ? null : (
                    <Badge className="ml-2" variant={result.interpretation === 'normal' ? 'success' : 'warning'}>
                      {result.interpretation === 'normal'
                        ? messages.normal
                        : result.interpretation === 'high'
                          ? messages.abnormalHigh
                          : result.interpretation === 'low'
                            ? messages.abnormalLow
                            : messages.abnormal}
                    </Badge>
                  )}
                </TableCell>
                <TableCell>{result.referenceRange?.text ?? '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  )
}

function MedicationConclusion({ catalog, detail, locale }: {
  catalog: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const conclusion = detail.medicationConclusion
  if (conclusion?.prescription === undefined && conclusion?.noMedication === undefined) {
    return <p className="text-sm text-muted-foreground">{messages.noMedicationConclusion}</p>
  }
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {(conclusion.prescriptionHistory ?? (conclusion.prescription ? [conclusion.prescription] : [])).map(item => (
        <PrescriptionHistory key={item.id} catalog={catalog} locale={locale} prescription={item} />
      ))}
      {conclusion.noMedicationHistory?.map(item => item.withdrawal && (
        <p key={item.id} className="text-sm text-muted-foreground">
          {messages.timeline_noMedicationConfirmed} · {formatDateTime(item.authoredAt, locale)} · {messages.timeline_noMedicationWithdrawn} · {formatDateTime(item.withdrawal.withdrawnAt, locale)}
        </p>
      ))}
      {conclusion.noMedication === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2 border-t pt-4 text-sm">
          <Badge variant="secondary">{messages.noMedicationConfirmed}</Badge>
          <span className="text-muted-foreground">
            {messages.authoredAt} {formatDateTime(conclusion.noMedication.authoredAt, locale)}
          </span>
        </div>
      )}
    </div>
  )
}

function PrescriptionHistory({ catalog, locale, prescription }: {
  catalog: ClinicalCatalog | undefined
  locale: WorkspaceLocale
  prescription: CompletedPrescription
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const catalogById = new Map((catalog?.medications ?? []).map(item => [item.id, item]))
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{messages.prescriptionNumber} {prescription.number}</Badge>
        <Badge variant="outline">{messages[prescriptionStatusMessageKeys[prescription.status]]}</Badge>
        <span className="text-xs text-muted-foreground">
          {messages.authoredAt} {formatDateTime(prescription.authoredAt, locale)}
          {prescription.authoredByName === undefined ? null : ` · ${locale === 'zh-CN' ? '开方医生' : 'Prescribed by'} ${prescription.authoredByName}`}
        </span>
      </div>
      {prescription.withdrawal === undefined ? null : (
        <span className="text-xs text-muted-foreground">
          {messages.prescriptionWithdrawn} · {formatDateTime(prescription.withdrawal.withdrawnAt, locale)}
        </span>
      )}
      <div className="min-w-0 overflow-x-auto">
        <Table className="min-w-[42rem]">
          <TableHeader>
            <TableRow>
              <TableHead>{messages.medication}</TableHead>
              <TableHead>{locale === 'zh-CN' ? '规格与包装' : 'Strength & package'}</TableHead>
              <TableHead>{messages.dose}</TableHead>
              <TableHead>{messages.frequency}</TableHead>
              <TableHead>{messages.route}</TableHead>
              <TableHead>{messages.course}</TableHead>
              <TableHead>{messages.quantity}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {prescription.items.map(item => {
              const { packageDescription, specText, unit } = resolveMedicationDisplayMeta(item, catalogById.get(item.catalogItemId))
              return (
                <TableRow key={item.medicationRequestId}>
                  <TableCell className="whitespace-normal break-words">{item.display}</TableCell>
                  <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                    {specText ? <span title={packageDescription}>{specText}</span> : '—'}
                  </TableCell>
                  <TableCell>{item.doseText}</TableCell>
                  <TableCell>{formatMedicationFrequency(item.frequencyCode, locale)}</TableCell>
                  <TableCell>{formatMedicationRoute(item.routeCode, locale)}</TableCell>
                  <TableCell>{item.courseDays} {messages.days}</TableCell>
                  <TableCell>{unit ? `${item.quantity} ${unit}` : item.quantity}</TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
