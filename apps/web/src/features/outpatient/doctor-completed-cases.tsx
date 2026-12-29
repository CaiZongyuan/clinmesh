import {
  type ClinicalCatalog,
  type DoctorCompletedCaseDetail,
  type SessionContext,
} from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@clinmesh/ui/components/dropdown-menu'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQuery } from '@tanstack/react-query'
import {
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  ClipboardListIcon,
  CopyIcon,
  FileClockIcon,
  FileJson2Icon,
  FilePenLineIcon,
  FileTextIcon,
  FilterIcon,
  FilterXIcon,
  FlaskConicalIcon,
  GitBranchIcon,
  LayoutDashboardIcon,
  LibraryBigIcon,
  LockIcon,
  RotateCcwIcon,
  SearchIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { DiseasePackPopover } from '../cds/index.ts'
import { DownstreamReturnPanel, readClinicalChangeset } from '../clinical-proposal/index.ts'
import {
  getClinicalCatalog,
  getDoctorCompletedCase,
  getDoctorCompletedCases,
  type DoctorCompletedCaseFilters,
} from '../../shell/api-client.ts'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import { PaginationControls } from '../../shell/pagination-controls.tsx'
import { WorkspaceHeaderPatient } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { sortDiagnosesPrimaryFirst } from './clinical-document-paper.tsx'
import { ClosureActions } from './closure-actions.tsx'
import { CompletedCaseDiagnosticsTab } from './completed-case-diagnostics-tab.tsx'
import { CompletedCaseDocumentTab, type CompletedDocumentViewMode } from './completed-case-document-tab.tsx'
import {
  buildCompletedCaseLineageGraph,
  buildCompletedCaseSnapshot,
  computeCompletedCaseGovernanceMetrics,
  sortClinicalDocumentsLatestFirst,
} from './completed-case-governance-model.ts'
import { CompletedCaseLineageTab, type LineageSubTab } from './completed-case-lineage-tab.tsx'
import {
  PrescriptionHistoryDialog,
  resolveCompletedMedicationHistory,
} from './completed-case-medication-history.tsx'
import { CompletedCaseOverviewTab, type CompletedCaseTabId } from './completed-case-overview-tab.tsx'
import {
  CompletedMedicationSection,
  formatCompletedDateTime,
  useCopyFeedback,
} from './completed-case-visual-primitives.tsx'
import { DiagnosisHistory } from './diagnosis-history.tsx'
import { diagnosisStatusLabel, diagnosisStatusVariant } from './diagnosis-status-label.ts'
import { EncounterReviewEntry } from './encounter-review-entry.tsx'
import { patientAge } from './patient-summary.tsx'
import { DoctorWorkspaceLayout } from './responsive-layout.tsx'
import { completedDownstreamKey } from './workspace-events.ts'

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

const allDiagnoses = '__all_diagnoses__'
const emptyFilters: FilterFormState = {
  completedFrom: '',
  completedTo: '',
  diagnosisCatalogItemId: allDiagnoses,
  patientId: '',
}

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

function countActiveFilters(filters: DoctorCompletedCaseFilters): number {
  let count = 0
  if (filters.patientId) count += 1
  if (filters.diagnosisCatalogItemId) count += 1
  if (filters.completedFrom) count += 1
  if (filters.completedTo) count += 1
  return count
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
  const zh = locale === 'zh-CN'
  const scope = [session.actor.workspaceId, session.actor.epoch, session.actor.actorId, session.actor.practitionerRoleId] as const
  const [draftFilters, setDraftFilters] = useState<FilterFormState>(emptyFilters)
  const [filters, setFilters] = useState<DoctorCompletedCaseFilters>({})
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false)
  const [quickSearch, setQuickSearch] = useState('')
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
    setQuickSearch('')
    search({})
  }

  const activeFilterCount = countActiveFilters(filters)
  const visibleItems = useMemo(() => {
    const items = cases.data?.items ?? []
    const needle = quickSearch.trim().toLowerCase()
    if (needle.length === 0) return items
    return items.filter(item => {
      const hay = `${item.patient.name} ${item.patient.identifier} ${item.primaryDiagnosis?.display ?? ''} ${item.primaryDiagnosis?.code ?? ''}`.toLowerCase()
      return hay.includes(needle)
    })
  }, [cases.data?.items, quickSearch])

  return (
    <DoctorWorkspaceLayout
      detailLabel={messages.completedCaseDetail}
      flowState={detail.data === undefined || detail.isError ? {} : { consultation: 'completed' }}
      locale={locale}
      queue={showDetail => (
        <aside aria-label={messages.consultationQueue} className="flex min-w-0 flex-col gap-2">
          <div className="border-b pb-2">{navigation}</div>

          {/* Docked Compact Search + Collapsible Server Filter Drawer */}
          <div className="flex min-w-0 flex-col gap-2 border-b pb-2">
            <div className="flex items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  aria-label={zh ? '快速定位已完诊病例' : 'Quick filter completed cases'}
                  autoComplete="off"
                  className="h-7 pl-7 text-xs"
                  onChange={event => setQuickSearch(event.target.value)}
                  placeholder={zh ? '姓名 / 患者号 / ICD...' : 'Name / ID / ICD...'}
                  value={quickSearch}
                />
              </div>
              <Button
                aria-expanded={filterDrawerOpen}
                className="h-7 shrink-0 px-2 text-xs"
                onClick={() => setFilterDrawerOpen(open => !open)}
                size="xs"
                type="button"
                variant={filterDrawerOpen || activeFilterCount > 0 ? 'secondary' : 'outline'}
              >
                <FilterIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '筛选' : 'Filter'}</span>
                {activeFilterCount > 0 ? (
                  <Badge className="h-4 px-1 text-[length:var(--text-2xs)]" variant="info">{activeFilterCount}</Badge>
                ) : null}
              </Button>
            </div>

            {filterDrawerOpen ? (
              <form aria-label={messages.completedCaseFilters} className="rounded-md border bg-muted/30 p-2.5" onSubmit={applyFilters}>
                <FieldSet className="gap-2.5">
                  <FieldLegend className="sr-only">{messages.completedCaseFilters}</FieldLegend>
                  <FieldGroup className="grid grid-cols-1 gap-2">
                    <Field>
                      <FieldLabel className="text-xs" htmlFor="completed-case-patient-id">{messages.completedPatientId}</FieldLabel>
                      <Input
                        autoComplete="off"
                        className="h-7 text-xs"
                        id="completed-case-patient-id"
                        onChange={event => setDraftFilters(current => ({
                          ...current,
                          patientId: event.target.value,
                        }))}
                        value={draftFilters.patientId}
                      />
                    </Field>
                    <Field>
                      <FieldLabel className="text-xs" htmlFor="completed-case-diagnosis">{messages.completedDiagnosis}</FieldLabel>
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
                    <div className="grid grid-cols-2 gap-1.5">
                      <Field>
                        <FieldLabel className="text-xs" htmlFor="completed-case-from">{messages.completedFrom}</FieldLabel>
                        <Input
                          autoComplete="off"
                          className="h-7 text-xs"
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
                        <FieldLabel className="text-xs" htmlFor="completed-case-to">{messages.completedTo}</FieldLabel>
                        <Input
                          autoComplete="off"
                          className="h-7 text-xs"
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
                    </div>
                  </FieldGroup>
                  <div className="flex flex-wrap justify-end gap-1.5">
                    <Button onClick={resetFilters} size="xs" type="button" variant="outline">
                      <FilterXIcon aria-hidden="true" data-icon="inline-start" />
                      {messages.resetCompletedCaseFilters}
                    </Button>
                    <Button size="xs" type="submit" variant="secondary">
                      <SearchIcon aria-hidden="true" data-icon="inline-start" />
                      {messages.searchCompletedCases}
                    </Button>
                  </div>
                </FieldSet>
              </form>
            ) : null}
          </div>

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
            ) : visibleItems.length === 0 ? (
              <Empty className="min-h-52 border">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><LibraryBigIcon aria-hidden="true" /></EmptyMedia>
                  <EmptyTitle>{messages.noCompletedCases}</EmptyTitle>
                  <EmptyDescription>{messages.noCompletedCasesDescription}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ul className="flex flex-col gap-1.5" data-workspace-queue-items="">
                {visibleItems.map(item => (
                  <li key={item.caseId}>
                    <Button
                      aria-label={messages.viewCompletedCase + ' ' + item.patient.name}
                      aria-pressed={selectedCaseId === item.caseId}
                      className={cn(
                        'h-auto w-full flex-col items-stretch gap-1 whitespace-normal rounded-lg border px-2.5 py-2 text-left',
                        selectedCaseId === item.caseId
                          ? 'border-info/45 bg-info/10 hover:bg-info/15'
                          : 'border-transparent hover:bg-secondary/70',
                      )}
                      onClick={() => { setSelectedCaseId(item.caseId); showDetail() }}
                      type="button"
                      variant="ghost"
                    >
                      <span className="flex min-w-0 items-center justify-between gap-2">
                        <span className="min-w-0 break-words text-sm font-semibold text-foreground">{item.patient.name}</span>
                        <Badge className="shrink-0 px-1.5 py-0 text-[length:var(--text-2xs)]" variant="secondary">{messages.encounterCompleted}</Badge>
                      </span>
                      <span className="flex min-w-0 items-center justify-between gap-1.5 text-xs">
                        <span className="min-w-0 truncate text-muted-foreground">{item.primaryDiagnosis?.display ?? '—'}</span>
                        {item.primaryDiagnosis?.code === undefined ? null : (
                          <Badge className="h-4 shrink-0 px-1 font-mono text-[length:var(--text-2xs)]" variant="outline">
                            {item.primaryDiagnosis.code}
                          </Badge>
                        )}
                      </span>
                      <span className="flex min-w-0 items-center justify-between gap-2 font-mono text-xs text-muted-foreground tabular-nums">
                        <span className="min-w-0 truncate">{item.patient.identifier}</span>
                        <span className="shrink-0">{formatCompletedDateTime(item.completedAt, locale)}</span>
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
      )}
      queueLabel={messages.consultationQueue}
      selectedCaseId={selectedCaseId}
    >
      {detail.isError || detail.data === undefined ? null : <WorkspaceHeaderPatient>{detail.data.patient.name}</WorkspaceHeaderPatient>}
      <section
        aria-labelledby="completed-case-detail-heading"
        className="@container/case-content flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <div className="sr-only">
          <h2 className="text-base font-semibold" id="completed-case-detail-heading">
            {messages.completedCaseDetail}
          </h2>
          {detail.data === undefined ? null : <Badge variant="outline">{messages.readOnlyDetail}</Badge>}
        </div>

        {detail.isPending && selectedCaseId !== undefined ? (
          <div className="p-4"><Skeleton className="h-72 w-full" /></div>
        ) : detail.isError ? (
          <div className="p-4">
            <CompletedCaseError
              error={detail.error}
              fallbackTitle={messages.completedCasesUnavailable}
              messages={messages}
            />
          </div>
        ) : detail.data === undefined ? (
          <div className="flex flex-1 items-center justify-center p-4">
            <Empty className="min-h-52 w-full max-w-md border">
              <EmptyHeader>
                <EmptyMedia variant="icon"><FileClockIcon aria-hidden="true" /></EmptyMedia>
                <EmptyTitle>{messages.selectCompletedCase}</EmptyTitle>
                <EmptyDescription>{messages.selectCompletedCaseDescription}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <CompletedCaseGovernanceView
            canCorrectReports={session.availableRoles.some(role => role.code === 'administrator')}
            catalog={catalog.data}
            detail={detail.data}
            key={detail.data.caseId}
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

function CompletedCaseGovernanceView({
  canCorrectReports,
  catalog,
  detail,
  locale,
  onImagingChanged,
  onOpenCorrection,
  scope,
  session,
}: {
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
  const zh = locale === 'zh-CN'
  const proposalEnabled = useModuleEnabled('clinical-proposal', session)
  const downstream = useQuery({
    enabled: proposalEnabled,
    queryFn: ({ signal }) => readClinicalChangeset('outpatient', detail.caseId, signal),
    queryKey: completedDownstreamKey(session.user.id, session.actor, detail.caseId),
    retry: false,
  })
  const [activeTab, setActiveTab] = useState<CompletedCaseTabId>('overview')
  const [docMode, setDocMode] = useState<CompletedDocumentViewMode>('paper')
  const [lineageSubTab, setLineageSubTab] = useState<LineageSubTab>('dag')
  const [snapshotOpen, setSnapshotOpen] = useState(false)
  const { copiedKey, copyText } = useCopyFeedback()

  const graph = useMemo(
    () => buildCompletedCaseLineageGraph(detail, catalog, locale),
    [catalog, detail, locale],
  )
  const metrics = useMemo(
    () => computeCompletedCaseGovernanceMetrics(detail, catalog, locale, graph.nodes.length),
    [catalog, detail, graph.nodes.length, locale],
  )
  const snapshotJson = useMemo(
    () => JSON.stringify(buildCompletedCaseSnapshot(detail, metrics), null, 2),
    [detail, metrics],
  )

  const hasCorrectableClinicalDocument = detail.clinicalDocuments.some(
    document => document.correctionSupported,
  )
  const hasCorrectableLaboratoryReport = canCorrectReports && detail.laboratoryRequests.some(
    request => request.correctionSupported
      && (request.report !== undefined || request.previousReports.length > 0),
  )
  const hasWithdrawablePrescription = (detail.medicationConclusion?.prescriptions ?? []).some(
    prescription => prescription.withdrawalSupported === true,
  )
  const hasAnyCorrection = hasCorrectableClinicalDocument
    || hasCorrectableLaboratoryReport
    || hasWithdrawablePrescription

  const sortedDocs = sortClinicalDocumentsLatestFirst(detail.clinicalDocuments)
  const latestDocVersion = sortedDocs[0]?.revisionNumber
  const age = patientAge(detail.patient.birthDate)
  const genderLabels: Readonly<Record<string, string>> = {
    female: messages.gender_female,
    male: messages.gender_male,
    other: messages.gender_other,
    unknown: messages.gender_unknown,
  }
  const genderLabel = detail.patient.gender === undefined ? undefined : genderLabels[detail.patient.gender]
  const demographics = [
    genderLabel,
    age === undefined ? undefined : messages.patientAge.replace('{age}', String(age)),
    detail.patient.birthDate,
  ].filter(Boolean).join(' · ')

  const navigateToTab = (tab: CompletedCaseTabId, subOption?: 'matrix' | 'dag' | 'assets' | 'audit') => {
    setActiveTab(tab)
    if (subOption === 'matrix') setDocMode('matrix')
    if (subOption === 'dag' || subOption === 'assets' || subOption === 'audit') setLineageSubTab(subOption)
  }

  const loopPct = metrics.activeInvestigationCount === 0
    ? 100
    : Math.round((metrics.acknowledgedInvestigationCount / metrics.activeInvestigationCount) * 100)

  const allInvestigationRequests = [
    ...detail.laboratoryRequests,
    ...detail.examinationRequests,
    ...detail.imagingRequests,
    ...detail.pathologyRequests,
  ]

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain bg-background">
      {/* 1. Sticky Governance Archive Header & 4-Dimension Posture Strip (scrolls with detail only on <560px narrow mobile) */}
      <header className="flex shrink-0 flex-col gap-2.5 border-b bg-card px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
            <span className="break-words text-base font-semibold text-foreground">{detail.patient.name}</span>
            {demographics ? <span className="text-xs text-muted-foreground">{demographics}</span> : null}

            <Button
              aria-label={copiedKey === 'patient-id'
                ? (zh ? `已复制患者标识 ${detail.patient.identifier}` : `Copied patient identifier ${detail.patient.identifier}`)
                : (zh ? `复制患者标识 ${detail.patient.identifier}` : `Copy patient identifier ${detail.patient.identifier}`)}
              className="h-5 gap-1 px-1.5 font-mono text-xs text-muted-foreground"
              onClick={() => copyText(detail.patient.identifier, 'patient-id')}
              size="xs"
              title={zh ? '点击复制患者标识' : 'Copy patient identifier'}
              type="button"
              variant="secondary"
            >
              <span>{detail.patient.identifier}</span>
              {copiedKey === 'patient-id' ? <CheckIcon aria-hidden="true" className="size-3 text-success" /> : null}
            </Button>

            <Badge variant="success">
              <LockIcon aria-hidden="true" className="size-3" />
              {zh ? '已完诊归档' : messages.encounterCompleted}
            </Badge>

            <Button
              aria-label={copiedKey === 'encounter-ref'
                ? (zh ? `已复制 FHIR 资源引用 Encounter/${detail.encounter.id}` : `Copied FHIR reference Encounter/${detail.encounter.id}`)
                : (zh ? `复制 FHIR 资源引用 Encounter/${detail.encounter.id}` : `Copy FHIR reference Encounter/${detail.encounter.id}`)}
              className="h-5 gap-1 border-info/35 bg-info/10 px-1.5 font-mono text-xs text-info hover:bg-info/15"
              onClick={() => copyText(`Encounter/${detail.encounter.id}`, 'encounter-ref')}
              size="xs"
              title={zh ? '点击复制 FHIR Encounter 资源引用' : 'Copy FHIR Encounter reference'}
              type="button"
              variant="outline"
            >
              <span>Encounter/{detail.encounter.id} · v{detail.encounter.versionId}</span>
              {copiedKey === 'encounter-ref' ? <CheckIcon aria-hidden="true" className="size-3 text-success" /> : null}
            </Button>

            <span className="text-xs text-muted-foreground tabular-nums">
              {messages.completedAt} {formatCompletedDateTime(detail.completedAt, locale)}
              {metrics.durationMinutes !== undefined && metrics.durationMinutes > 0
                ? ` (${metrics.durationMinutes}m)`
                : ''}
            </span>

            <DiseasePackPopover
              asOf={detail.completedAt}
              canWrite={false}
              chipClassName="h-5 gap-1 rounded-md px-1.5 text-xs font-normal"
              locale={locale}
              scope={scope}
              target={{ caseId: detail.caseId, kind: 'outpatient' }}
            />
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <EncounterReviewEntry caseId={detail.caseId} locale={locale} patientName={detail.patient.name} />
            <ClosureActions
              completedCaseId={detail.caseId}
              encounterId={detail.encounter.id}
              locale={locale}
              patientId={detail.patient.id}
              requests={allInvestigationRequests}
              session={session}
            />
            <Button onClick={() => setSnapshotOpen(true)} size="xs" type="button" variant="outline">
              <FileJson2Icon aria-hidden="true" className="size-3.5" />
              {zh ? '结构化快照' : 'JSON snapshot'}
            </Button>

            {hasAnyCorrection ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button size="xs" type="button" variant="outline">
                      <span>{zh ? '受控更正' : 'Controlled amendments'}</span>
                      <ChevronDownIcon aria-hidden="true" className="size-3" />
                    </Button>
                  }
                />
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                    {zh ? '归档后写入均强制留痕与修订理由' : 'Post-archive edits require reason & provenance'}
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {hasCorrectableClinicalDocument ? (
                    <DropdownMenuItem onClick={() => onOpenCorrection(detail.caseId, 'clinical-document')}>
                      <FilePenLineIcon aria-hidden="true" className="size-3.5" />
                      <span>{messages.openClinicalDocumentCorrection}</span>
                    </DropdownMenuItem>
                  ) : null}
                  {hasCorrectableLaboratoryReport ? (
                    <DropdownMenuItem onClick={() => onOpenCorrection(detail.caseId, 'laboratory')}>
                      <FlaskConicalIcon aria-hidden="true" className="size-3.5" />
                      <span>{messages.openLaboratoryReportCorrection}</span>
                    </DropdownMenuItem>
                  ) : null}
                  {hasWithdrawablePrescription ? (
                    <DropdownMenuItem onClick={() => onOpenCorrection(detail.caseId, 'medication-conclusion')}>
                      <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                      <span>{messages.withdrawPrescription}</span>
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        </div>

        {/* 4-Dimension Data Governance Posture Strip */}
        <div
          aria-label={zh ? '单病例数据治理四维体检' : 'Encounter data governance posture'}
          className="grid grid-cols-2 gap-2 @min-[780px]/case-content:grid-cols-4"
          data-testid="completed-case-governance-strip"
          role="group"
        >
          <GovernancePostureCard
            badge={metrics.applicableFieldCount === 0
              ? (zh ? '无文书' : 'None')
              : (zh ? `必填 ${metrics.requiredFilledCount}/${metrics.requiredTotalCount}` : `Req ${metrics.requiredFilledCount}/${metrics.requiredTotalCount}`)}
            badgeVariant={metrics.requiredFilledCount === metrics.requiredTotalCount && metrics.applicableFieldCount > 0 ? 'success' : 'secondary'}
            barPct={metrics.completenessPct}
            barTone="success"
            dimension={zh ? '结构化完整度' : 'Completeness'}
            kahnTag="Completeness"
            onClick={() => navigateToTab('document', 'matrix')}
            value={metrics.applicableFieldCount === 0
              ? '0/0'
              : `${metrics.filledApplicableFields}/${metrics.applicableFieldCount} (${metrics.completenessPct}%)`}
          />
          <GovernancePostureCard
            badge={metrics.standardLabBadge ?? (zh ? '国标对齐' : 'Standardized')}
            badgeVariant="info"
            barPct={metrics.totalDiagnosisCount === 0 ? 100 : Math.round((metrics.codedDiagnosisCount / metrics.totalDiagnosisCount) * 100)}
            barTone="info"
            dimension={zh ? '标准编码合规' : 'Conformance'}
            kahnTag="Conformance"
            onClick={() => navigateToTab('diagnosis-med')}
            value={`ICD-10 · ${metrics.codedDiagnosisCount}/${metrics.totalDiagnosisCount}`}
          />
          <GovernancePostureCard
            badge={metrics.medicationClosureLabel}
            badgeVariant={metrics.medicationClosureTone}
            barPct={loopPct}
            barTone={loopPct === 100 ? 'success' : 'warning'}
            dimension={zh ? '临床闭环达成' : 'Closed-Loop'}
            kahnTag="EMR L6 Loop"
            onClick={() => navigateToTab('diagnostics')}
            value={zh
              ? `报告已阅 ${metrics.acknowledgedInvestigationCount}/${metrics.activeInvestigationCount}`
              : `Acked ${metrics.acknowledgedInvestigationCount}/${metrics.activeInvestigationCount}`}
          />
          <GovernancePostureCard
            badge={metrics.revisionCount > 0
              ? (zh ? `${metrics.revisionCount} 次留痕变更` : `${metrics.revisionCount} amendments`)
              : (zh ? '首签闭环' : 'Clean archive')}
            badgeVariant={metrics.revisionCount > 0 ? 'info' : 'success'}
            barPct={100}
            barTone="info"
            dimension={zh ? 'FHIR 血缘与留痕' : 'Provenance'}
            kahnTag="Provenance"
            onClick={() => navigateToTab('lineage', 'dag')}
            value={zh ? `${metrics.resourceCount} 个离散实体` : `${metrics.resourceCount} entities`}
          />
        </div>
      </header>

      {/* 2. Five Progressive Workspace Tabs */}
      <Tabs
        className="flex min-w-0 flex-col gap-0 @min-[560px]/case-content:min-h-0 @min-[560px]/case-content:flex-1 @min-[560px]/case-content:overflow-hidden"
        onValueChange={value => {
          if (
            value === 'overview'
            || value === 'document'
            || value === 'diagnostics'
            || value === 'diagnosis-med'
            || value === 'lineage'
          ) {
            setActiveTab(value)
          }
        }}
        value={activeTab}
      >
        <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between gap-2 overflow-x-auto border-b bg-card px-4 py-2 @min-[560px]/case-content:static">
          <TabsList
            aria-label={zh ? '已完诊病例分区' : 'Completed case sections'}
            className="h-9 w-fit gap-1 rounded-lg border border-border bg-muted/75 p-1"
          >
            <TabsTrigger
              className="h-7 cursor-pointer gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-card/65 hover:text-foreground data-selected:font-semibold data-selected:text-info"
              value="overview"
            >
              <LayoutDashboardIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '临床总览' : 'Overview'}</span>
              {metrics.criticalCount > 0 ? (
                <Badge className="h-4 px-1 text-[length:var(--text-2xs)]" variant="destructive">
                  {zh ? `危急 ${metrics.criticalCount}` : `${metrics.criticalCount}`}
                </Badge>
              ) : null}
            </TabsTrigger>

            <TabsTrigger
              className="h-7 cursor-pointer gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-card/65 hover:text-foreground data-selected:font-semibold data-selected:text-info"
              value="document"
            >
              <FileTextIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '正式病历' : 'Record'}</span>
              {latestDocVersion === undefined ? null : (
                <Badge className="h-4 px-1 font-mono text-[length:var(--text-2xs)]" variant={latestDocVersion > 1 ? 'info' : 'secondary'}>
                  v{latestDocVersion}
                </Badge>
              )}
            </TabsTrigger>

            <TabsTrigger
              className="h-7 cursor-pointer gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-card/65 hover:text-foreground data-selected:font-semibold data-selected:text-info"
              value="diagnostics"
            >
              <FlaskConicalIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '检验检查与闭环' : 'Diagnostics'}</span>
              {metrics.activeInvestigationCount + metrics.cancelledInvestigationCount > 0 ? (
                <Badge className="h-4 px-1 text-[length:var(--text-2xs)] tabular-nums" variant={metrics.totalAbnormalCount > 0 ? 'warning' : 'secondary'}>
                  {metrics.activeInvestigationCount + metrics.cancelledInvestigationCount}
                </Badge>
              ) : null}
            </TabsTrigger>

            <TabsTrigger
              className="h-7 cursor-pointer gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-card/65 hover:text-foreground data-selected:font-semibold data-selected:text-info"
              value="diagnosis-med"
            >
              <ClipboardListIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '诊断与用药' : 'Dx & Meds'}</span>
              {metrics.totalDiagnosisCount > 0 ? (
                <Badge className="h-4 px-1 text-[length:var(--text-2xs)] tabular-nums" variant="secondary">
                  {metrics.totalDiagnosisCount}
                </Badge>
              ) : null}
            </TabsTrigger>

            <TabsTrigger
              className="h-7 cursor-pointer gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-card/65 hover:text-foreground data-selected:font-semibold data-selected:text-info"
              value="lineage"
            >
              <GitBranchIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '数据血缘与审计' : 'Lineage & Audit'}</span>
              <Badge className="h-4 px-1 font-mono text-[length:var(--text-2xs)]" variant="info">
                {metrics.resourceCount} FHIR
              </Badge>
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="min-w-0 space-y-3 bg-background p-4 @min-[560px]/case-content:min-h-0 @min-[560px]/case-content:flex-1 @min-[560px]/case-content:overflow-y-auto @min-[560px]/case-content:overscroll-contain">
          <DownstreamReturnPanel groups={downstream.data?.changeset?.groups ?? []} locale={locale} readOnly />

          <TabsContent className="m-0" value="overview">
            <CompletedCaseOverviewTab
              catalog={catalog}
              detail={detail}
              locale={locale}
              metrics={metrics}
              onNavigateTab={navigateToTab}
              onOpenMedicationCorrection={() => onOpenCorrection(detail.caseId, 'medication-conclusion')}
            />
          </TabsContent>

          <TabsContent className="m-0" value="document">
            <CompletedCaseDocumentTab
              detail={detail}
              locale={locale}
              mode={docMode}
              onModeChange={setDocMode}
              session={session}
            />
          </TabsContent>

          <TabsContent className="m-0" value="diagnostics">
            <CompletedCaseDiagnosticsTab
              canCorrectReports={canCorrectReports}
              catalog={catalog}
              detail={detail}
              locale={locale}
              onImagingChanged={onImagingChanged}
              session={session}
            />
          </TabsContent>

          <TabsContent className="m-0" value="diagnosis-med">
            <CompletedCaseDiagnosisAndMedicationTab
              catalog={catalog}
              detail={detail}
              locale={locale}
              onOpenMedicationCorrection={() => onOpenCorrection(detail.caseId, 'medication-conclusion')}
            />
          </TabsContent>

          <TabsContent className="m-0" value="lineage">
            <CompletedCaseLineageTab
              catalog={catalog}
              detail={detail}
              graph={graph}
              locale={locale}
              onSubTabChange={setLineageSubTab}
              subTab={lineageSubTab}
            />
          </TabsContent>
        </div>
      </Tabs>

      {/* Structured Snapshot Dialog */}
      <Dialog onOpenChange={setSnapshotOpen} open={snapshotOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{zh ? '已完诊结构化治理快照（脱敏预览）' : 'Structured encounter governance snapshot'}</DialogTitle>
            <DialogDescription className="font-mono text-xs">
              Encounter/{detail.encounter.id} · FHIR R5 5.0.0 · v{detail.encounter.versionId}
            </DialogDescription>
          </DialogHeader>
          <div>
            <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground">
              {snapshotJson}
            </pre>
          </div>
          <DialogFooter>
            <Button onClick={() => setSnapshotOpen(false)} size="sm" type="button" variant="outline">
              {zh ? '关闭' : 'Close'}
            </Button>
            <Button
              onClick={() => copyText(snapshotJson, 'snapshot-json')}
              size="sm"
              type="button"
            >
              {copiedKey === 'snapshot-json' ? <CheckIcon aria-hidden="true" className="size-3.5" /> : <CopyIcon aria-hidden="true" className="size-3.5" />}
              {copiedKey === 'snapshot-json' ? (zh ? '已复制' : 'Copied') : (zh ? '复制快照 JSON' : 'Copy JSON')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function GovernancePostureCard({
  badge,
  badgeVariant,
  barPct,
  barTone,
  dimension,
  kahnTag,
  onClick,
  value,
}: {
  badge: string
  badgeVariant: 'info' | 'secondary' | 'success' | 'warning'
  barPct: number
  barTone: 'info' | 'success' | 'warning'
  dimension: string
  kahnTag: string
  onClick: () => void
  value: string
}): React.JSX.Element {
  return (
    <Button
      className="h-auto w-full min-w-0 flex-col items-stretch gap-1 rounded-md border bg-muted/25 px-2.5 py-2 text-left font-normal hover:border-info/45 hover:bg-card"
      onClick={onClick}
      type="button"
      variant="ghost"
    >
      <span className="flex w-full min-w-0 items-center justify-between gap-1 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium">{dimension}</span>
        <span className="shrink-0 font-mono text-[length:var(--text-2xs)] opacity-75">{kahnTag}</span>
      </span>
      <span className="flex w-full min-w-0 items-baseline justify-between gap-1.5">
        <span className="min-w-0 truncate text-xs font-semibold text-foreground tabular-nums">{value}</span>
        <Badge className="h-4 shrink-0 px-1.5 text-[length:var(--text-2xs)]" variant={badgeVariant}>{badge}</Badge>
      </span>
      <span aria-hidden="true" className="h-1 w-full overflow-hidden rounded-full bg-border">
        <span
          className={cn(
            'block h-full rounded-full transition-all',
            barTone === 'success' ? 'bg-success' : barTone === 'warning' ? 'bg-warning' : 'bg-info',
          )}
          style={{ width: `${Math.max(0, Math.min(100, barPct))}%` }}
        />
      </span>
    </Button>
  )
}

function CompletedCaseDiagnosisAndMedicationTab({
  catalog,
  detail,
  locale,
  onOpenMedicationCorrection,
}: {
  catalog: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  onOpenMedicationCorrection?: (() => void) | undefined
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const medicationSummary = resolveCompletedMedicationHistory(detail.medicationConclusion)

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Card className="gap-0 py-0 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
          <CardTitle className="text-sm font-semibold">{messages.diagnosisRecord}</CardTitle>
          {detail.diagnosis === undefined ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground tabular-nums">
                {messages.diagnosisConfirmedAt} {formatCompletedDateTime(detail.diagnosis.confirmedAt, locale)}
              </span>
              <Badge className="font-mono text-xs" variant="secondary">
                {zh ? `第 ${detail.diagnosis.revisionNumber} 版` : `v${detail.diagnosis.revisionNumber}`}
              </Badge>
              <DiagnosisHistory
                confirmation={detail.diagnosis}
                history={detail.diagnosisHistory}
                locale={locale}
              />
            </div>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-3 p-3.5">
          {detail.diagnosis === undefined ? (
            <p className="text-sm text-muted-foreground">{messages.noDiagnosisConfirmation}</p>
          ) : (
            <div className="min-w-0 overflow-x-auto rounded-md border">
              <Table className="min-w-[40rem]">
                <TableHeader>
                  <TableRow>
                    <TableHead>{messages.diagnosisRole}</TableHead>
                    <TableHead>{zh ? '诊断状态' : 'Diagnosis status'}</TableHead>
                    <TableHead>{messages.diagnosisCode}</TableHead>
                    <TableHead>{messages.diagnosisDisplay}</TableHead>
                    <TableHead>{messages.diagnosisNote}</TableHead>
                    <TableHead>FHIR Condition</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sortDiagnosesPrimaryFirst(detail.diagnosis.entries).map(entry => (
                    <TableRow
                      className={entry.verificationStatus === 'refuted' ? 'opacity-65' : undefined}
                      key={entry.conditionId}
                    >
                      <TableCell>
                        <Badge variant={entry.role === 'primary' ? 'success' : 'secondary'}>
                          {entry.role === 'primary' ? messages.primaryDiagnosis : messages.secondaryDiagnosis}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant={diagnosisStatusVariant(entry.verificationStatus)}>
                          {diagnosisStatusLabel(locale, entry.verificationStatus)}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs font-semibold">{entry.code}</TableCell>
                      <TableCell className={cn('whitespace-normal break-words font-medium', entry.verificationStatus === 'refuted' && 'line-through')}>
                        {entry.display}
                      </TableCell>
                      <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">{entry.note ?? '—'}</TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">Condition/{entry.conditionId}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="gap-0 py-0 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
          <CardTitle className="text-sm font-semibold">{messages.medicationConclusion}</CardTitle>
          {medicationSummary.revisions.length === 0 ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {medicationSummary.latestAuthoredAt === undefined ? null : (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {messages.authoredAt} {formatCompletedDateTime(medicationSummary.latestAuthoredAt, locale)}
                </span>
              )}
              <PrescriptionHistoryDialog
                catalog={catalog}
                conclusion={detail.medicationConclusion}
                locale={locale}
                showResourceIds
              />
            </div>
          )}
        </CardHeader>
        <CardContent className="p-3.5">
          <CompletedMedicationSection
            catalog={catalog}
            detail={detail}
            locale={locale}
            onOpenMedicationCorrection={onOpenMedicationCorrection}
            showEvolution
            showResourceIds
          />
        </CardContent>
      </Card>
    </div>
  )
}
