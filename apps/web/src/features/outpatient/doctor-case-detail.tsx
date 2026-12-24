import { ReportTimeNotice } from './report-time-notice.tsx'
import { LegacyDraftMigrationBanner } from './legacy-draft-migration-banner.tsx'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { resolveOutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import { doctorCaseSectionSchema, type DoctorCaseSection } from '@clinmesh/contracts/doctor-history'
import { isDemoProfileCapabilityDisabled } from '@clinmesh/contracts/runtime-assembly'
import type { MedicationRoute } from '@clinmesh/contracts/medication-safety'
import type { OutpatientInvestigationActionContext } from '../diagnostics/index.ts'
import {
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type DoctorCaseDetail,
  type EncounterCompletionPreview,
  type EncounterCompletionTarget
} from '@clinmesh/contracts/his'
import { Alert, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { Textarea } from '@clinmesh/ui/components/textarea'
import type { useQuery, UseQueryResult } from '@tanstack/react-query'
import { CheckCircleIcon, CheckIcon, ClipboardPenIcon, FileSignatureIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { diagnosisEvidenceOptions } from './diagnosis-evidence.tsx'
import { useExternalDocuments } from './use-external-documents.ts'
import { AdvicePortal } from '../../shell/advice-slot.tsx'
import { ClinicalAdvice } from './clinical-advice.tsx'
import {
  getClinicalCatalog,
  previewClinicalSign
} from '../../shell/api-client.ts'
import { useActiveDemoProfile } from '../../shell/module-availability.ts'
import type { CompletedCaseCorrectionTarget } from './doctor-completed-cases.tsx'
import { useWorkspaceCardView, WorkspaceTabs } from '../../shell/workspace-card-layout.tsx'
import {
  getWorkspaceErrorMessage,
  getWorkspaceErrorTitle,
} from '../../shell/workspace-error.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'
import {
  ClinicalDocumentPage,
  resolveVisibleClinicalNoteChiefComplaint,
  type ClinicalDocumentPageActions,
  type VisibleChiefComplaintState,
} from './clinical-document-page.tsx'
import type { ClinicalDocumentPaperMeta } from './clinical-document-paper.tsx'
import { type ClinicalDocumentUpdates } from './clinical-document-updates.tsx'
import { useRefetchDiseasePacksOnChange } from '../cds/index.ts'
import { DoctorAssistantSummary } from './doctor-assistant-summary.tsx'
import { type ConsultationPageAction } from './consultation-page.tsx'
import type { DiagnosisPageActions } from './diagnosis-page.tsx'
import { FloatingConsultationWidget } from './floating-consultation-widget.tsx'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { doctorCaseStatusLabel } from './doctor-case-status.ts'
import { caseDetailSectionByCompletionTarget, caseInvestigationRequests, encounterCompletionTargetElementIds, ErrorAlert, SubmittingFieldset, usesStructuredClinicalDocument, type DoctorAgentDraftHydrationRevisions, type InvestigationCategory, type InvestigationView } from './doctor-case-support.tsx'
import { DoctorDraftScope, DoctorDraftField as Field } from './doctor-draft-fields.tsx'
import { useDoctorPreparation } from './doctor-preparation-state.tsx'
import { RevisitEditor } from './doctor-revisit-editor.tsx'
import type { ImagingPageActions } from './imaging-page.tsx'
import {
  ClinicalDownstreamReturns,
  ChangesetRecoveryPanel,
  NOTE_TO_CLINICAL_DOCUMENT_FIELD,
  StructuredDirectivesList,
  computeOutpatientSectionBadgeCounts,
  countSafeUnadoptedDraftsInGroup,
  findOpenDraftGroup,
  listAttentionGroups,
  listDirectiveReceipts,
  scrollAndFlashProposalElement,
  useClinicalProposalLocatorStore,
  type ChangesetRecoverRequest,
  type ClinicalNotePayloadScalarKey,
} from '../clinical-proposal/index.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import type { LaboratoryPageActions } from './laboratory-page.tsx'
import type { PathologyPageActions } from './pathology-page.tsx'
import { investigationStage } from '../../shell/outpatient-report-records.ts'
import { PatientBanner } from './patient-summary.tsx'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import { buildOutpatientClinicalScoreRevision, loadOutpatientScores } from '../cds/index.ts'
import { DocumentEntry } from './doctor-history-panel.tsx'
import { OutpatientRecordReferenceStrip } from './outpatient-record-reference-strip.tsx'
import type { PrevisitReferenceConfig } from './previsit-handoff-panel.tsx'
import { EncounterReviewEntry } from './encounter-review-entry.tsx'
import { useExaminationServices, useImagingServices, usePathologyServices } from './outpatient-reference-queries.ts'
import { buildOutpatientTabPendingTooltip } from './outpatient-tab-pending.ts'
import type { PrescriptionPageActions } from './prescription-page.tsx'
import { DoctorCaseLayout, DoctorCasePanel } from './responsive-layout.tsx'

const AdviceDocuments = lazyWorkspace(() => import('./external-documents.tsx'), 'overlay')
const OutpatientClinicalScoresDisclosure = lazyWorkspace(loadOutpatientScores, 'parent')
const loadDiagnosis = () => import('./diagnosis-page.tsx').then(mod => ({ default: mod.DiagnosisPage }))
const loadPrescription = () => import('./prescription-page.tsx').then(mod => ({ default: mod.PrescriptionPage }))
const DiagnosisPage = lazyWorkspace(loadDiagnosis)
const PrescriptionPage = lazyWorkspace(loadPrescription)
const loadLaboratory = () => import('./laboratory-page.tsx').then(mod => ({ default: mod.LaboratoryPage }))
const loadUnifiedInvestigation = () => import('./outpatient-unified-investigation-panel.tsx').then(mod => ({ default: mod.OutpatientUnifiedInvestigationPanel }))
const loadExamination = () => import('./examination-page.tsx').then(mod => ({ default: mod.ExaminationPage }))
const loadPathology = () => import('./pathology-page.tsx').then(mod => ({ default: mod.PathologyPage }))
const loadInvestigationOverview = () => import('./investigation-overview.tsx').then(mod => ({ default: mod.InvestigationOverview }))
const OutpatientUnifiedInvestigationPanel = lazyWorkspace(loadUnifiedInvestigation)
const loadReportReader = () => import('./outpatient-report-reader.tsx').then(mod => ({ default: mod.OutpatientReportReader }))
const loadImaging = () => import('./imaging-page.tsx').then(mod => ({ default: mod.ImagingPage }))
const ImagingPage = lazyWorkspace(loadImaging)
const LaboratoryPage = lazyWorkspace(loadLaboratory)
const ExaminationPage = lazyWorkspace(loadExamination)
const PathologyPage = lazyWorkspace(loadPathology)
const InvestigationOverview = lazyWorkspace(loadInvestigationOverview)
const OutpatientReportReader = lazyWorkspace(loadReportReader, 'overlay')

export function CaseDetail({
  demoPresetNoiseReduction = false,
  investigationActionContext,
  patientActions,
  previsit,
  previsitProgress,
  clinicalDocumentUpdates,
  onCompletionNavigateChange,
  onOpenCompletion,
  agentDraftHydrationRevisions,
  recommendationScope,
  recommendationRevision,
  catalog,
  clinicalDocumentActions,
  completion,
  consultationAction,
  correctionTarget,
  detail,
  diagnosisActions,
  indicationCode,
  issueOrderError,
  issueOrderPending,
  laboratoryItemId,
  laboratoryCatalog,
  laboratoryRequestActions,
  investigationView,
  onSelectInvestigation,
  onSelectInvestigationRequest,
  imagingActions,
  pathologyActions,
  locale,
  messages,
  onClinicalDocumentChange,
  onIssueOrder,
  onIndicationChange,
  onCorrectionNavigationHandled,
  onPreviewSign,
  onLaboratoryItemChange,
  paperMeta,
  pillContainer,
  prescriptionActions,
  referenceCatalogSearches,
  onSaveDraft,
  onSaveRevisit,
  onSign,
  onStart: _onStart,
  onStartRevisit: _onStartRevisit,
  saveDraftError,
  saveDraftPending,
  saveDraftSuccess,
  saveRevisitError,
  saveRevisitPending,
  saveRevisitSuccess,
  signCompleted,
  signError,
  signPending,
  signPreview,
  signPreviewError,
  signPreviewPending,
  startError,
  startPending: _startPending,
  startRevisitError,
  startRevisitPending: _startRevisitPending,
  workingClinicalDocument,
}: {
  demoPresetNoiseReduction?: boolean | undefined
  investigationActionContext?: OutpatientInvestigationActionContext | undefined
  previsit?: PrevisitReferenceConfig | undefined
  previsitProgress?: ReactNode
  patientActions: ReactNode
  clinicalDocumentUpdates: ClinicalDocumentUpdates
  agentDraftHydrationRevisions: DoctorAgentDraftHydrationRevisions
  recommendationScope: string
  recommendationRevision: string
  catalog: ReturnType<typeof useQuery<Awaited<ReturnType<typeof getClinicalCatalog>>>>
  clinicalDocumentActions: ClinicalDocumentPageActions
  completion: UseQueryResult<EncounterCompletionPreview, Error>
  onCompletionNavigateChange?: (navigate: (target: EncounterCompletionTarget) => void) => void
  onOpenCompletion?: (() => void) | undefined
  consultationAction: ConsultationPageAction
  correctionTarget: CompletedCaseCorrectionTarget | undefined
  detail: DoctorCaseDetail
  diagnosisActions: DiagnosisPageActions
  indicationCode: string
  issueOrderError: Error | null
  issueOrderPending: boolean
  laboratoryCatalog: ClinicalCatalog['laboratory']
  laboratoryItemId: string
  investigationView: InvestigationView
  onSelectInvestigation: (category: InvestigationCategory, requestId?: string, reportId?: string) => void
  onSelectInvestigationRequest: (category: InvestigationCategory, requestId: string) => void
  laboratoryRequestActions: LaboratoryPageActions
  imagingActions: ImagingPageActions
  pathologyActions: PathologyPageActions
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onClinicalDocumentChange: (document: ClinicalDocumentContent) => void
  onIssueOrder: () => void
  onIndicationChange: (value: string) => void
  onCorrectionNavigationHandled: () => void
  onPreviewSign: () => void
  onLaboratoryItemChange: (value: string) => void
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  pillContainer?: HTMLElement | null | undefined
  prescriptionActions: PrescriptionPageActions
  referenceCatalogSearches: ReferenceCatalogSearches
  onSaveDraft: (input: { assessment: string; historyOfPresentIllness: string }) => void
  onSaveRevisit: (input: {
    diagnosis: { code: string; display: string }
    document: { assessment: string; plan: string }
    medications: Array<{
      catalogItemId: string
      doseText: string
      frequencyCode: string
      quantity: number
      routeCode: MedicationRoute
    }>
  }) => void
  onSign: () => void
  onStart: () => void
  onStartRevisit: () => void
  saveDraftError: Error | null
  saveDraftPending: boolean
  saveDraftSuccess: boolean
  saveRevisitError: Error | null
  saveRevisitPending: boolean
  saveRevisitSuccess: boolean
  signCompleted: boolean
  signError: Error | null
  signPending: boolean
  signPreview: Awaited<ReturnType<typeof previewClinicalSign>>['data'] | undefined
  signPreviewError: Error | null
  signPreviewPending: boolean
  startError: Error | null
  startPending: boolean
  startRevisitError: Error | null
  startRevisitPending: boolean
  workingClinicalDocument: ClinicalDocumentContent
}): React.JSX.Element {
  const firstVisitDraft = detail.drafts?.firstVisit
  const firstVisitForm = useRef<HTMLFormElement>(null)
  const handoffReadonly = detail.careTeamAccess?.handoffReadonly === true
  const canWrite = !handoffReadonly && detail.careTeamAccess?.canWrite !== false
  const claimableAwaitingDoctor = detail.status === 'awaiting-doctor'
    && !handoffReadonly
    && detail.careTeamAccess?.canClaim === true
  const canPostCompleteCorrection = !handoffReadonly && detail.encounter.status === 'completed'
  const readOnly = detail.encounter.status !== 'in-progress'
    || handoffReadonly
    || (detail.careTeamAccess?.canWrite === false && !claimableAwaitingDoctor)
  const visitNotStarted = detail.status === 'awaiting-doctor'
  const clinicalReadOnly = readOnly || visitNotStarted
  const activeDemoProfile = useActiveDemoProfile()
  const pathologyDisabled = demoPresetNoiseReduction
    || isDemoProfileCapabilityDisabled(activeDemoProfile, 'pathology-consultation')
  const visibleInvestigationCategory: InvestigationCategory = pathologyDisabled && investigationView.category === 'pathology'
    ? 'laboratory'
    : investigationView.category
  const [investigationTabOverride, setInvestigationTabOverride] = useState<{ caseId: string; mode: 'all' | 'category' }>({
    caseId: detail.caseId,
    mode: 'all',
  })
  const activeInvestigationTab: 'all' | InvestigationCategory = detail.consultation === undefined
    ? 'laboratory'
    : investigationTabOverride.caseId === detail.caseId && investigationTabOverride.mode === 'category'
      ? visibleInvestigationCategory
      : 'all'
  const preparation = useDoctorPreparation()
  const changesetContext = useOutpatientChangeset()
  const changesetController = changesetContext?.controller
  const changeset = changesetController?.changeset ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? false
  const currentActorId = changesetContext?.currentActorId ?? ''
  const [recoverError, setRecoverError] = useState<string | null>(null)
  const [pendingRecoverGroupId, setPendingRecoverGroupId] = useState<string | null>(null)
  const [pendingDirectiveId, setPendingDirectiveId] = useState<string | null>(null)
  const sectionView = useWorkspaceCardView('doctor-case-section')
  const parsedSection = doctorCaseSectionSchema.safeParse(sectionView.tab)
  const activeSection = parsedSection.success && parsedSection.data !== 'consultation' ? parsedSection.data : 'record'
  const [visited, setVisited] = useState({ diagnosis: false, prescription: false })
  useEffect(() => {
    if ((activeSection === 'diagnosis' || activeSection === 'prescription') && !visited[activeSection]) {
      setVisited(current => ({ ...current, [activeSection]: true }))
    }
  }, [activeSection, visited])
  const floatingConsultationExpanded = useFloatingConsultationStore(state => state.expanded)
  const showFloatingConsultationPill = detail.consultation !== undefined && !floatingConsultationExpanded && pillContainer === undefined
  useRefetchDiseasePacksOnChange({ caseId: detail.caseId, kind: 'outpatient' }, recommendationScope, activeSection)
  const setActiveSection = useCallback((section: DoctorCaseSection) => sectionView.setTab(section), [sectionView.setTab])
  const [openRecordRevisionNonce, setOpenRecordRevisionNonce] = useState(0)
  const [verifyFromPrescription, setVerifyFromPrescription] = useState(false)
  const orderGate = resolveOutpatientOrderPrerequisiteGate(detail, section => {
    const primary = detail.diagnosis?.confirmation?.entries.find(item => item.role === 'primary')
    setVerifyFromPrescription(activeSection === 'prescription' && section === 'diagnosis'
      && !!primary && primary.verificationStatus !== 'confirmed')
    setActiveSection(section)
  })
  const reviseRecordForMedication = useCallback((summaryLine: string) => {
    const trimmedSummary = summaryLine.trim()
    if (trimmedSummary.length > 0 && !workingClinicalDocument.disposition.includes(trimmedSummary)) {
      const currentDisposition = workingClinicalDocument.disposition.trim()
      const nextDisposition = currentDisposition.length === 0
        ? trimmedSummary
        : `${currentDisposition}\n${trimmedSummary}`
      const nextDocument: ClinicalDocumentContent = {
        ...workingClinicalDocument,
        disposition: nextDisposition,
      }
      onClinicalDocumentChange(nextDocument)
      if (changesetController !== undefined && clinicalProposalEnabled) {
        void changesetController.enqueueEdit([{
          groupKind: 'clinical-note',
          action: 'patch',
          operations: [{ kind: 'set', fieldPath: 'clinicalNote.disposition', value: nextDisposition }],
        }]).catch(() => {})
      }
    }
    setOpenRecordRevisionNonce(current => current + 1)
    setActiveSection('record')
  }, [changesetController, clinicalProposalEnabled, onClinicalDocumentChange, setActiveSection, workingClinicalDocument])
  const [pendingNavigation, setPendingNavigation] = useState<{
    source: 'checklist' | 'correction'
    target: EncounterCompletionTarget
  }>()
  const detailRoot = useRef<HTMLDivElement>(null)
  const externalDocsQuery = useExternalDocuments(detail.caseId, recommendationScope, !visitNotStarted && detail.encounter.status !== 'completed')
  const [viewDocument, setViewDocument] = useState<string>()
  const newDocument = externalDocsQuery.data?.documents.find(doc => doc.available && !doc.hasSupplement && !doc.verifiedByMe
    && (!doc.patientId || doc.patientId === detail.patient.id) && (doc.version > 1 || !!doc.supplements))
  const externalDocumentCount = externalDocsQuery.isSuccess ? externalDocsQuery.data.documents.filter(doc => !doc.hasSupplement).length : 0
  const correctionNavigationKey = useRef<string | undefined>(undefined)
  // 有报告时开单区默认收起；按病例记住展开，完诊、纠正与问诊跳转到检查时自动展开。
  const [orderingOpenFor, setOrderingOpenFor] = useState<string>()
  const orderingCollapsed = investigationActionContext !== undefined && orderingOpenFor !== detail.caseId && investigationStage(detail) !== 'order'
  const navigateInvestigationTarget = useCallback((target: EncounterCompletionTarget): void => {
    if (target === 'laboratory' || target === 'imaging' || target === 'pathology' || target === 'examination') {
      const requests = caseInvestigationRequests(detail)[target]
      const selected = requests?.find(request => request.status === 'reported')
        ?? requests?.find(request => request.report !== undefined)
        ?? requests?.[0]
      setInvestigationTabOverride({ caseId: detail.caseId, mode: 'category' })
      onSelectInvestigation(target, selected?.id)
      setOrderingOpenFor(detail.caseId)
    }
  }, [detail.caseId, detail.laboratoryRequests, detail.imagingRequests, detail.pathologyRequests, detail.examinationRequests, onSelectInvestigation])
  useEffect(() => {
    if (correctionTarget === undefined) return
    const key = `${detail.caseId}:${correctionTarget}`
    if (correctionNavigationKey.current === key) return
    correctionNavigationKey.current = key
    navigateInvestigationTarget(correctionTarget)
    setActiveSection(caseDetailSectionByCompletionTarget[correctionTarget])
    setPendingNavigation({ source: 'correction', target: correctionTarget })
  }, [correctionTarget, detail.caseId, navigateInvestigationTarget])

  useEffect(() => {
    if (pendingNavigation === undefined) return
    const root = detailRoot.current
    if (!root || activeSection !== caseDetailSectionByCompletionTarget[pendingNavigation.target]) return
    const observer = new MutationObserver(focusTarget)
    function focusTarget() {
      if (!pendingNavigation) return
      const target = root?.querySelector<HTMLElement>(`#${encounterCompletionTargetElementIds[pendingNavigation.target]}`)
      if (!target) return
      observer.disconnect()
      const control = pendingNavigation.source === 'checklist' && pendingNavigation.target === 'diagnosis'
        ? target.querySelector<HTMLElement>('[data-primary-verification]') : null
      const focus = control ?? target
      focus.focus()
      focus.scrollIntoView?.({ block: 'start' })
      if (pendingNavigation.source === 'correction') onCorrectionNavigationHandled()
      setPendingNavigation(undefined)
    }
    observer.observe(root, { childList: true, subtree: true })
    focusTarget()
    return () => observer.disconnect()
  }, [activeSection, investigationView.category, onCorrectionNavigationHandled, pendingNavigation])

  const navigateToCompletionTarget = useCallback((target: EncounterCompletionTarget): void => {
    navigateInvestigationTarget(target)
    setActiveSection(caseDetailSectionByCompletionTarget[target])
    setPendingNavigation({ source: 'checklist', target })
  }, [navigateInvestigationTarget])
  useEffect(() => {
    onCompletionNavigateChange?.(navigateToCompletionTarget)
  }, [navigateToCompletionTarget, onCompletionNavigateChange])

  const overviewWorkflow = readOnly ? null : detail.status === 'awaiting-doctor' ? (
    startError === null ? null : (
      <ErrorAlert
        message={getWorkspaceErrorMessage(startError, messages)}
        title={getWorkspaceErrorTitle(startError, messages, messages.operationFailed)}
      />
    )
  ) : detail.status === 'awaiting-revisit' ? (
    startRevisitError === null ? null : (
      <ErrorAlert
        message={getWorkspaceErrorMessage(startRevisitError, messages)}
        title={getWorkspaceErrorTitle(startRevisitError, messages, messages.operationFailed)}
      />
    )
  ) : null

  const firstVisitRecord = readOnly || detail.status !== 'first-visit' ? null : (
    <DoctorDraftScope caseId={detail.caseId} kind="first-visit" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['first-visit'] ?? 0} locale={locale}><section aria-labelledby="first-visit-heading" className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold" id="first-visit-heading">{messages.firstVisitRecord}</h3>
      <form
        aria-labelledby="first-visit-heading"
        ref={firstVisitForm}
        key={`${detail.caseId}:${firstVisitDraft?.version ?? 0}:${agentDraftHydrationRevisions['first-visit'] ?? 0}`}
        onSubmit={event => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          onSaveDraft({
            assessment: String(data.get('assessment') ?? ''),
            historyOfPresentIllness: String(data.get('historyOfPresentIllness') ?? ''),
          })
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="first-visit-history">{messages.historyOfPresentIllness}</FieldLabel>
            <Textarea
              defaultValue={firstVisitDraft?.historyOfPresentIllness}
              id="first-visit-history"
              name="historyOfPresentIllness"
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="first-visit-assessment">{messages.firstVisitAssessment}</FieldLabel>
            <Textarea
              defaultValue={firstVisitDraft?.assessment}
              id="first-visit-assessment"
              name="assessment"
              required
            />
          </Field>
          <div className="flex justify-end">
            <Button disabled={saveDraftPending} type="submit">
              <ClipboardPenIcon data-icon="inline-start" />
              {messages.saveFirstVisitDraft}
            </Button>
          </div>
          {saveDraftSuccess ? (
            <Alert><CheckIcon aria-hidden="true" /><AlertTitle>{messages.draftSaved}</AlertTitle></Alert>
          ) : null}
          {saveDraftError === null ? null : (
            <ErrorAlert
              message={getWorkspaceErrorMessage(saveDraftError, messages)}
              title={getWorkspaceErrorTitle(saveDraftError, messages, messages.operationFailed)}
            />
          )}
        </FieldGroup>
      </form>
    </section></DoctorDraftScope>
  )

  const revisitWorkflow = readOnly
    || detail.status !== 'revisit-draft'
    || detail.consultation !== undefined
    ? null
    : catalog.isPending ? <Skeleton className="h-72 w-full" /> : catalog.isError ? (
      <ErrorAlert
        message={getWorkspaceErrorMessage(catalog.error, messages)}
        title={getWorkspaceErrorTitle(catalog.error, messages, messages.consultationUnavailable)}
      />
    ) : (
      <div className="flex flex-col gap-3">
        {saveRevisitSuccess ? (
          <Alert><CheckIcon aria-hidden="true" /><AlertTitle>{messages.revisitDraftSaved}</AlertTitle></Alert>
        ) : null}
        {detail.drafts?.prescription === undefined ? null : (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">{messages.prescriptionNumber}</span>
            <Badge variant="outline">{detail.drafts.prescription.number}</Badge>
          </div>
        )}
        <DoctorDraftScope caseId={detail.caseId} kind="revisit" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['revisit'] ?? 0} locale={locale}><RevisitEditor
          catalog={catalog.data}
          detail={detail}
          key={`${detail.caseId}:${detail.drafts?.prescription?.version ?? 0}:${agentDraftHydrationRevisions.revisit ?? 0}`}
          locale={locale}
          messages={messages}
          onSave={onSaveRevisit}
          pending={saveRevisitPending}
        /></DoctorDraftScope>
        {saveRevisitError === null ? null : (
          <ErrorAlert
            message={getWorkspaceErrorMessage(saveRevisitError, messages)}
            title={getWorkspaceErrorTitle(saveRevisitError, messages, messages.operationFailed)}
          />
        )}
        {signCompleted ? null : (
          <section aria-labelledby="clinical-sign-heading" className="flex flex-col gap-3 border-t pt-5">
            <div className="flex justify-end">
              <Button
                agentResponsibility
                disabled={signPreviewPending}
                onClick={onPreviewSign}
                type="button"
                variant="outline"
              >
                <FileSignatureIcon data-icon="inline-start" />
                {messages.previewClinicalSign}
              </Button>
            </div>
            {signPreviewError === null ? null : (
              <ErrorAlert
                message={getWorkspaceErrorMessage(signPreviewError, messages)}
                title={getWorkspaceErrorTitle(signPreviewError, messages, messages.operationFailed)}
              />
            )}
            {signPreview === undefined ? null : (
              <div className="flex flex-col gap-3">
                <h3 className="text-sm font-semibold" id="clinical-sign-heading">
                  {messages.clinicalSignPreview}
                </h3>
                <dl className="grid grid-cols-1 gap-3 text-sm @min-[640px]/case-content:grid-cols-2">
                  <div>
                    <dt className="text-muted-foreground">{messages.diagnosis}</dt>
                    <dd className="font-medium">
                      {signPreview.summary.diagnosis.code} · {signPreview.summary.diagnosis.display}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{messages.documentSummary}</dt>
                    <dd className="font-medium">{signPreview.summary.document.assessment}</dd>
                    <dd className="text-muted-foreground">{signPreview.summary.document.plan}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{messages.amount}</dt>
                    <dd className="font-medium">{formatFen(signPreview.medicationTotalFen, locale)}</dd>
                  </div>
                </dl>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{messages.medication}</TableHead>
                      <TableHead>{messages.quantity}</TableHead>
                      <TableHead>{messages.unitPrice}</TableHead>
                      <TableHead>{messages.subtotal}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {signPreview.summary.medications.map(medication => (
                      <TableRow key={medication.medicationRequestId}>
                        <TableCell className="font-medium">
                          {locale === 'zh-CN' ? medication.nameZh : medication.nameEn}
                        </TableCell>
                        <TableCell>{medication.quantity}</TableCell>
                        <TableCell>{formatFen(medication.unitPriceFen, locale)}</TableCell>
                        <TableCell>{formatFen(medication.subtotalFen, locale)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                <div className="flex justify-end">
                  <Button data-agent-confirm={messages.confirmClinicalSign} disabled={signPending} onClick={onSign} type="button">
                    <CheckCircleIcon data-icon="inline-start" />
                    {messages.confirmClinicalSign}
                  </Button>
                </div>
              </div>
            )}
            {signError === null ? null : (
              <ErrorAlert
                message={getWorkspaceErrorMessage(signError, messages)}
                title={getWorkspaceErrorTitle(signError, messages, messages.operationFailed)}
              />
            )}
          </section>
        )}
      </div>
    )

  const locateRequest = useClinicalProposalLocatorStore(state => state.request)
  const clearLocateRequest = useClinicalProposalLocatorStore(state => state.clear)

  useEffect(() => {
    if (locateRequest === null) return
    const { nonce, target } = locateRequest
    if (target.targetKind === 'sign-bar') {
      const signBarEl = document.querySelector<HTMLElement>('[data-changeset-sign-bar="true"]')
      scrollAndFlashProposalElement(signBarEl)
      clearLocateRequest(nonce)
      return
    }
    if (
      target.section === 'record'
      || target.section === 'diagnosis'
      || target.section === 'laboratory'
      || target.section === 'prescription'
    ) {
      if (activeSection !== target.section) {
        setActiveSection(target.section)
      }
    }
    if (target.investigationKind !== undefined) {
      setInvestigationTabOverride({ caseId: detail.caseId, mode: 'category' })
      if (investigationView.category !== target.investigationKind) {
        onSelectInvestigation(target.investigationKind)
      }
    }
    const observer = new MutationObserver(locate)
    function locate() {
      const rootEl = detailRoot.current
      let targetEl: HTMLElement | null = null
      if (rootEl !== null && target.fieldPath !== undefined) {
        const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(target.fieldPath)
          : target.fieldPath.replace(/"/g, '\\"')
        targetEl = rootEl.querySelector<HTMLElement>(`[data-changeset-field="${escaped}"]`)
        if (targetEl === null && target.fieldPath.startsWith('clinicalNote.')) {
          const scalarKey = target.fieldPath.slice('clinicalNote.'.length) as ClinicalNotePayloadScalarKey
          const docKey = NOTE_TO_CLINICAL_DOCUMENT_FIELD[scalarKey]
          if (docKey !== undefined) {
            targetEl = rootEl.querySelector<HTMLElement>(`[data-clinical-document-field="${docKey}"]`)
          }
        }
      }
      if (targetEl === null && rootEl !== null && target.investigationKind !== undefined) {
        targetEl = rootEl.querySelector<HTMLElement>(`[data-changeset-investigation="${target.investigationKind}"]`)
      }
      if (targetEl === null && rootEl !== null && target.section !== undefined) {
        targetEl = rootEl.querySelector<HTMLElement>(`[data-changeset-section="${target.section}"]`)
      }
      if (!targetEl && rootEl && (target.section === 'diagnosis' || target.section === 'prescription' || target.section === 'laboratory')) {
        observer.observe(rootEl, { childList: true, subtree: true })
        return
      }
      observer.disconnect()
      scrollAndFlashProposalElement(targetEl)
      clearLocateRequest(nonce)
    }
    const rafId = window.requestAnimationFrame(locate)
    return () => {
      observer.disconnect()
      window.cancelAnimationFrame(rafId)
    }
  }, [activeSection, clearLocateRequest, investigationView.category, locateRequest, onSelectInvestigation, setActiveSection])

  // 刷新只跟随报告版本和已阅状态，普通轮询不得触发定位或重复动画。
  const reportVersion = JSON.stringify([detail.caseId, detail.sameVisitReportViews,
    ...[detail.examinationRequests, detail.laboratoryRequests].flatMap(items =>
      items?.requests.map(item => [item.id, item.status, item.report?.revisionNumber, item.report?.acknowledgement?.id]) ?? [])])
  const refreshNotes = changesetController?.refreshChangeset
  const previousReports = useRef(reportVersion)
  useEffect(() => {
    if (previousReports.current === reportVersion) return
    previousReports.current = reportVersion
    if (!clinicalReadOnly && clinicalProposalEnabled) void refreshNotes?.().catch(() => {})
  }, [refreshNotes, reportVersion, clinicalReadOnly, clinicalProposalEnabled])
  const activeCaseChangeset = !clinicalReadOnly
    && changeset?.status !== 'closed'
    && changeset?.subjectId === detail.caseId
    && changeset.patientId === detail.patient.id
    ? changeset
    : null
  const suggestionCounts = { diagnosis: 0, laboratory: 0, prescription: 0 }
  if (activeCaseChangeset !== null) {
    for (const group of activeCaseChangeset.groups) {
      if (group.status !== 'draft') continue
      const count = countSafeUnadoptedDraftsInGroup(group)
      if (group.groupKind === 'diagnosis-set') suggestionCounts.diagnosis += count
      if (group.groupKind === 'investigation-batch' && !(pathologyDisabled && group.investigationKind === 'pathology')) {
        suggestionCounts.laboratory += count
      }
      if (group.groupKind === 'medication-conclusion' || group.groupKind === 'prescription-sheet') {
        suggestionCounts.prescription += count
      }
    }
  }
  const hasDraftInvestigationKind = (kind: 'examination' | 'imaging' | 'pathology') =>
    activeCaseChangeset?.groups.some(
      group => group.status === 'draft' && group.groupKind === 'investigation-batch' && group.investigationKind === kind,
    ) ?? false
  const examServicesForTooltip = useExaminationServices(detail.caseId, hasDraftInvestigationKind('examination'))
  const imagingServicesForTooltip = useImagingServices(detail.caseId, hasDraftInvestigationKind('imaging'))
  const pathologyServicesForTooltip = usePathologyServices(detail.caseId, !pathologyDisabled && hasDraftInvestigationKind('pathology'))
  const investigationServiceNames = new Map<string, string>([
    ...(examServicesForTooltip.data?.items.map(item => [item.service.id, item.service.name] as const) ?? []),
    ...(imagingServicesForTooltip.data?.items.map(item => [item.service.id, item.service.name] as const) ?? []),
    ...(pathologyServicesForTooltip.data?.items.map(item => [item.service.id, item.service.name] as const) ?? []),
  ])
  const openNoteGroup = activeCaseChangeset !== null
    ? findOpenDraftGroup(activeCaseChangeset, 'clinical-note')
    : undefined
  const [editorChiefComplaint, setEditorChiefComplaint] = useState<(VisibleChiefComplaintState & { readonly caseId: string }) | undefined>(undefined)
  const handleVisibleChiefComplaintChange = useCallback((next: VisibleChiefComplaintState) => {
    setEditorChiefComplaint(prev => (
      prev !== undefined
      && prev.caseId === detail.caseId
      && prev.value === next.value
      && prev.pendingReview === next.pendingReview
        ? prev
        : { caseId: detail.caseId, ...next }
    ))
  }, [detail.caseId])
  const structuredEditorActive = !visitNotStarted && usesStructuredClinicalDocument(detail)
  const bannerChiefComplaintState: VisibleChiefComplaintState | undefined = structuredEditorActive
    ? (editorChiefComplaint?.caseId === detail.caseId
        ? editorChiefComplaint
        : resolveVisibleClinicalNoteChiefComplaint({
            detail,
            noteGroup: openNoteGroup,
            workingDocument: workingClinicalDocument,
          }))
    : undefined
  const noteSummary = openNoteGroup?.reportSummary
  const showReportReview = () => {
    setActiveSection('record')
    const host = detailRoot.current
    requestAnimationFrame(() => {
      if (!host?.isConnected || detailRoot.current !== host) return
      const target = host.querySelector<HTMLElement>('[data-clinical-document-field="auxiliaryExamination"]')
      target?.scrollIntoView({ block: 'start', behavior: 'instant' })
    })
  }
  const onReviewAssessment = noteSummary && noteSummary.status !== 'stale'
    ? showReportReview : undefined
  const attentionGroups = listAttentionGroups(changeset)
  const directiveReceipts = listDirectiveReceipts(changeset).map(item => item.directive)
  const sectionBadgeCounts = computeOutpatientSectionBadgeCounts(activeCaseChangeset, {
    excludePathology: pathologyDisabled,
  })

  const handleRecoverGroup = useCallback(async (request: ChangesetRecoverRequest) => {
    if (changesetController === undefined) return
    setRecoverError(null)
    setPendingRecoverGroupId(request.group.groupId)
    try {
      await changesetController.recoverMutation.mutateAsync({
        groupId: request.group.groupId,
        expectedGroupStatus: request.group.status,
        action: request.action,
        ...(request.reconciliationVerdict === undefined ? {} : { reconciliationVerdict: request.reconciliationVerdict }),
        ...(request.externalReceiptId === undefined ? {} : { externalReceiptId: request.externalReceiptId }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
      })
      if (
        request.action === 'return-to-draft'
        && request.group.groupKind === 'prescription-sheet'
      ) {
        await changesetController.previewSignMutation.mutateAsync({
          selectedGroupIds: [request.group.groupId],
        }).catch(() => {})
      }
    } catch (error) {
      setRecoverError(
        error instanceof Error
          ? getWorkspaceErrorMessage(error, messages)
          : messages.serviceErrorDescription,
      )
    } finally {
      setPendingRecoverGroupId(null)
    }
  }, [changesetController, messages])

  const handleAcknowledgeDirective = useCallback(async (directive: { readonly directiveId: string; readonly status: 'pending-copy-acknowledgement' | 'acknowledged' }) => {
    if (changesetController === undefined) return
    setPendingDirectiveId(directive.directiveId)
    try {
      await changesetController.acknowledgeDirectiveMutation.mutateAsync({
        directiveId: directive.directiveId,
        expectedStatus: directive.status,
      })
    } finally {
      setPendingDirectiveId(null)
    }
  }, [changesetController])

  const handleAppendHistoryFromAdvice = useCallback((nextHistory: string) => {
    const nextDocument: ClinicalDocumentContent = {
      ...workingClinicalDocument,
      historyOfPresentIllness: nextHistory,
    }
    onClinicalDocumentChange(nextDocument)
    if (changesetController !== undefined && clinicalProposalEnabled) {
      void changesetController.enqueueEdit([{
        groupKind: 'clinical-note',
        action: 'patch',
        operations: [{ kind: 'set', fieldPath: 'clinicalNote.historyOfPresentIllness', value: nextHistory }],
      }]).catch(() => {})
    }
  }, [changesetController, clinicalProposalEnabled, onClinicalDocumentChange, workingClinicalDocument])
  const hasSignedClinicalDocument = (detail.clinicalDocument?.signed.length ?? 0) > 0

  return (
    <DoctorCaseLayout>
      {investigationActionContext?.reading && investigationActionContext.onClose && (
        <OutpatientReportReader key={`reader:${detail.caseId}`} summary={noteSummary} onReview={showReportReview}
          initialId={investigationActionContext.reading} onClose={investigationActionContext.onClose}
          context={investigationActionContext} detail={detail} locale={locale} readOnly={clinicalReadOnly} />
      )}
      {viewDocument && externalDocsQuery.data?.documents.some(doc => doc.documentId === viewDocument) && <AdviceDocuments
        caseId={detail.caseId} patientId={detail.patient.id} scope={recommendationScope} initialDocumentId={viewDocument}
        zh={locale === 'zh-CN'} canWrite={canWrite && !clinicalReadOnly} close={() => setViewDocument(undefined)} />}
      <ReportTimeNotice key={detail.caseId} detail={detail} />
      {!clinicalReadOnly ? (
        <AdvicePortal>
          <ClinicalAdvice
            key={`encounter-advice:${recommendationScope}:${detail.caseId}:${detail.encounter.id}`}
            catalog={catalog.data}
            completion={completion.data}
            investigationServiceNames={investigationServiceNames}
            laboratoryCatalog={laboratoryCatalog}
            newDocument={newDocument && {
              title: newDocument.title ?? externalDocsQuery.data?.documents.find(doc => doc.documentId === newDocument.supplements)?.title ?? (locale === 'zh-CN' ? '外院资料' : 'External document'),
              version: newDocument.edition ?? newDocument.version,
              verify: () => setViewDocument(newDocument.documentId),
            }}
            appendHistory={hasSignedClinicalDocument ? undefined : handleAppendHistoryFromAdvice}
            caseId={detail.caseId}
            detail={detail}
            history={workingClinicalDocument.historyOfPresentIllness}
            locale={locale}
            onNavigateSection={target => {
              if (target.section === 'laboratory' && target.investigationKind) {
                setOrderingOpenFor(detail.caseId)
              }
              useClinicalProposalLocatorStore.getState().locate({
                targetKind: target.fieldPath ? 'field' : 'section',
                section: target.section,
                ...(target.investigationKind ? { investigationKind: target.investigationKind } : {}),
                ...(target.fieldPath ? { fieldPath: target.fieldPath } : {}),
              })
            }}
            onOpenCompletion={onOpenCompletion}
            onReviewAssessment={onReviewAssessment}
            onReadReport={investigationActionContext?.onRead}
            patientId={detail.patient.id}
            revision={recommendationRevision}
            scope={recommendationScope}
            turns={detail.consultation?.turns ?? []}
            workingDocument={workingClinicalDocument}
          />
        </AdvicePortal>
      ) : null}
      <div
        ref={detailRoot}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        data-agent-single-track="true"
        data-consultation-pill-active={showFloatingConsultationPill ? '' : undefined}
      >
        <PatientBanner
          headerActions={(
            <>
              {!visitNotStarted ? (
                <DocumentEntry
                  key={JSON.stringify([recommendationScope, detail.caseId])}
                  canWrite={canWrite && !clinicalReadOnly}
                  patientId={detail.patient.id}
                  caseId={detail.caseId}
                  scope={recommendationScope}
                  zh={locale === 'zh-CN'}
                  count={externalDocumentCount}
                />
              ) : null}
              {!visitNotStarted ? (
                <EncounterReviewEntry caseId={detail.caseId} locale={locale} patientName={detail.patient.name} />
              ) : null}
            </>
          )}
          patientActions={demoPresetNoiseReduction || handoffReadonly || detail.careTeamAccess?.canWrite === false ? undefined : patientActions}
          liveChiefComplaint={bannerChiefComplaintState?.value}
          liveChiefComplaintPending={bannerChiefComplaintState?.pendingReview}
          workingDocument={workingClinicalDocument}
          detail={detail}
          messages={messages}
          statusText={doctorCaseStatusLabel(detail.status, messages)}
          assistant={(
            <SectionErrorBoundary
              locale={locale}
              resetKey={detail.caseId}
              sectionLabel={locale === 'zh-CN' ? '门诊质控与辅助摘要' : 'Clinical assistant summary'}
              testId="doctor-assistant-summary-error-boundary"
              variant="inline"
            >
              <DoctorAssistantSummary key={detail.caseId} completion={completion} detail={detail} clinicalDocument={workingClinicalDocument}
                locale={locale} messages={messages} scope={recommendationScope} onNavigateToCompletionTarget={navigateToCompletionTarget} />
            </SectionErrorBoundary>
          )}
        />

        {overviewWorkflow === null ? null : (
          <div className="shrink-0 border-b p-4">{overviewWorkflow}</div>
        )}

        {!clinicalReadOnly && clinicalProposalEnabled && changesetController !== undefined ? (
          <div className="flex shrink-0 flex-col gap-2 px-4 pt-3 empty:hidden">
            {demoPresetNoiseReduction ? null : (
              <LegacyDraftMigrationBanner
                caseId={detail.caseId}
                changeset={changeset}
                encounterId={detail.encounter.id}
                locale={locale}
                onMigrate={edits => changesetController.enqueueEdit(edits)}
              />
            )}
            <ChangesetRecoveryPanel
              currentActorId={currentActorId}
              errorMessage={recoverError}
              groups={attentionGroups}
              locale={locale}
              onRecover={(request) => { void handleRecoverGroup(request) }}
              pendingGroupId={pendingRecoverGroupId}
            />
            <StructuredDirectivesList
              directives={directiveReceipts}
              locale={locale}
              onAcknowledge={(directive) => { void handleAcknowledgeDirective(directive) }}
              pendingDirectiveId={pendingDirectiveId}
            />
          </div>
        ) : null}

        <WorkspaceTabs id="doctor-case-section" locale={locale} value={activeSection}
          onValueChange={value => {
            const section = doctorCaseSectionSchema.safeParse(value)
            if (section.success && section.data !== 'consultation') setActiveSection(section.data)
          }}
          items={([
            { value: 'record', label: messages.outpatientTabRecord },
            { value: 'diagnosis', label: messages.diagnosis, assistant: suggestionCounts.diagnosis },
            { value: 'laboratory', label: messages.outpatientTabLaboratory, assistant: suggestionCounts.laboratory },
            { value: 'prescription', label: messages.prescription, assistant: suggestionCounts.prescription },
          ] as const).map(item => {
            const assistantCount = 'assistant' in item ? item.assistant : 0
            const tabCount = Math.max(0, sectionBadgeCounts[item.value] - assistantCount)
            const hasNumericBadge = !clinicalReadOnly && (tabCount > 0 || assistantCount > 0)
            const pendingTooltip = hasNumericBadge
              ? buildOutpatientTabPendingTooltip({
                  catalog: catalog.data,
                  changeset: activeCaseChangeset,
                  detail,
                  isActive: item.value === activeSection,
                  laboratoryCatalog,
                  locale,
                  pathologyDisabled,
                  section: item.value,
                  sectionLabel: item.label,
                  serviceNames: investigationServiceNames,
                })
              : undefined
            return {
              ...item,
              ...(item.value === activeSection && { status: 'current' as const }),
              ...(!clinicalReadOnly && tabCount > 0 ? { count: tabCount } : {}),
              ...(pendingTooltip === undefined ? {} : { pendingTooltip }),
            }
          })}>

          <span id="clinical-document-update-notice" className="sr-only" role="status">
            {Object.keys(clinicalDocumentUpdates.fields).length === 0 ? '' : messages.clinicalDocumentHasUpdates}
          </span>
          {activeSection === 'record' || Object.keys(clinicalDocumentUpdates.fields).length === 0 ? null : <Button className="self-start" onClick={() => setActiveSection('record')} size="sm" type="button" variant="ghost">
            {messages.outpatientTabRecord} · {messages.clinicalDocumentUpdatesShort}
          </Button>}

          <DoctorCasePanel keepMounted={usesStructuredClinicalDocument(detail)} value="record"><DoctorDraftScope caseId={detail.caseId} kind="record" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['record'] ?? 0} locale={locale}>
            <div className="flex flex-col gap-2">
              <OutpatientRecordReferenceStrip
                key={`${recommendationScope}:${detail.caseId}`}
                activeSection={activeSection}
                clinicalReadOnly={clinicalReadOnly}
                detail={detail}
                locale={locale}
                onOpenReport={(kind, requestId, reportId) => {
                  if (investigationActionContext?.onRead) return investigationActionContext.onRead(reportId)
                  setInvestigationTabOverride({ caseId: detail.caseId, mode: 'category' })
                  onSelectInvestigation(kind, requestId, reportId)
                  setActiveSection('laboratory')
                }}
                previsit={previsit}
                revision={recommendationRevision}
                scope={recommendationScope}
              />
              <div className="min-w-0">
                {visitNotStarted ? (
                  <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-4 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{locale === 'zh-CN' ? '待接诊患者摘要' : 'Awaiting visit summary'}</span>
                      {previsitProgress}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {detail.presentation?.summary ?? detail.triage?.chiefComplaint}
                    </p>
                  </div>
                ) : !usesStructuredClinicalDocument(detail) ? firstVisitRecord : (
                  <ClinicalDocumentPage
                    actions={clinicalDocumentActions}
                    allowRevision={(canWrite && !clinicalReadOnly) || (canPostCompleteCorrection && correctionTarget === 'clinical-document')}
                    defaultRevisionOpen={(canWrite || canPostCompleteCorrection) && correctionTarget === 'clinical-document'}
                    demoPresetNoiseReduction={demoPresetNoiseReduction}
                    formalCorrectionMode={correctionTarget === 'clinical-document'}
                    openRevisionRequest={openRecordRevisionNonce}
                    detail={detail}
                    diagnosisCatalog={catalog.data?.diagnoses}
                    hideInlineActions
                    updates={clinicalDocumentUpdates}
                    elementId={encounterCompletionTargetElementIds['clinical-document']}
                    key={`structured-clinical-document:${detail.caseId}:${agentDraftHydrationRevisions.record ?? 0}`}
                    locale={locale}
                    messages={messages}
                    onDocumentChange={onClinicalDocumentChange}
                    onVisibleChiefComplaintChange={handleVisibleChiefComplaintChange}
                    paperMeta={paperMeta}
                    workingDocument={workingClinicalDocument}
                  />
                )}
              </div>
            </div>
          </DoctorDraftScope></DoctorCasePanel>

          <DoctorCasePanel keepMounted={detail.consultation !== undefined && visited.diagnosis} value="diagnosis"><DoctorDraftScope caseId={detail.caseId} kind="diagnosis" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['diagnosis'] ?? 0} locale={locale}>
            <SubmittingFieldset disabled={preparation?.submitting('diagnosis') === true}>
              {detail.consultation === undefined ? revisitWorkflow : catalog.isPending ? (
                <Skeleton className="h-72 w-full" />
              ) : catalog.isError ? (
                <ErrorAlert
                  message={getWorkspaceErrorMessage(catalog.error, messages)}
                  title={getWorkspaceErrorTitle(catalog.error, messages, messages.consultationUnavailable)}
                />
              ) : (
                <DiagnosisPage
                  actions={diagnosisActions}
                  verifyPrimary={verifyFromPrescription && activeSection === 'diagnosis'}
                  onVerificationClose={() => {
                    setVerifyFromPrescription(false)
                    setActiveSection('prescription')
                    requestAnimationFrame(() => detailRoot.current?.querySelector<HTMLElement>('[data-agent-section="prescription"] [data-outpatient-order-gate] button:last-child')?.focus())
                  }}
                  evidenceOptions={diagnosisEvidenceOptions(detail, locale, messages, externalDocsQuery.data, id => {
                    if (investigationActionContext?.onRead) investigationActionContext.onRead(id)
                    else setActiveSection('laboratory')
                  })}
                  recommendationScope={recommendationScope}
                  recommendationRevision={recommendationRevision}
                  caseId={detail.caseId}
                  catalog={catalog.data.diagnoses}
                  encounter={detail.encounter}
                  elementId={encounterCompletionTargetElementIds.diagnosis}
                  key={`${detail.caseId}:${agentDraftHydrationRevisions.diagnosis ?? 0}`}
                  locale={locale}
                  messages={messages}
                  readOnly={clinicalReadOnly}
                  referenceSearch={referenceCatalogSearches.diagnoses}
                  state={detail.diagnosis}
                />
              )}
              <SectionErrorBoundary
                locale={locale}
                resetKey={detail.caseId}
                sectionLabel={locale === 'zh-CN' ? '临床评分卡片' : 'Clinical scores panel'}
                testId="clinical-scores-error-boundary"
                variant="inline"
              >
                <OutpatientClinicalScoresDisclosure
                  key={detail.caseId}
                  caseId={detail.caseId}
                  clinicalRevision={buildOutpatientClinicalScoreRevision(detail, recommendationRevision)}
                  encounterId={detail.encounter.id}
                  encounterVersion={detail.encounter.versionId}
                  locale={locale}
                  readOnly={clinicalReadOnly}
                  scope={recommendationScope}
                />
              </SectionErrorBoundary>
            </SubmittingFieldset>
          </DoctorDraftScope></DoctorCasePanel>

          <DoctorCasePanel value="laboratory">
            {changesetController ? <ClinicalDownstreamReturns controller={changesetController} locale={locale} readOnly={clinicalReadOnly}
              groups={changeset?.groups.filter(group => group.groupKind === 'investigation-batch'
                && (activeInvestigationTab === 'all'
                  ? group.investigationKind !== 'pathology'
                  : group.investigationKind === visibleInvestigationCategory))} /> : null}
            {investigationActionContext?.onRead && <InvestigationOverview context={investigationActionContext} detail={detail} locale={locale}
              onRead={investigationActionContext.onRead} readOnly={clinicalReadOnly} />}
            {investigationActionContext === undefined || investigationStage(detail) === 'order' ? null : (
              <Button aria-expanded={!orderingCollapsed} className="h-auto min-h-9 w-full justify-start gap-2 whitespace-normal text-left" onClick={() => setOrderingOpenFor(orderingCollapsed ? detail.caseId : undefined)} variant="outline">
                <span className="font-semibold">{orderingCollapsed ? (locale === 'zh-CN' ? '继续开单' : 'Continue ordering') : (locale === 'zh-CN' ? '收起开单区' : 'Collapse ordering')}</span>
                <span className="text-xs text-muted-foreground">
                  {pathologyDisabled
                    ? (locale === 'zh-CN' ? '检验 · 功能检查 · 放射检查' : 'Laboratory · Functional examination · Radiology')
                    : (locale === 'zh-CN' ? '检验 · 功能检查 · 放射检查 · 病理会诊' : 'Laboratory · Functional examination · Radiology · Pathology')}
                </span>
              </Button>
            )}
            <Tabs className={orderingCollapsed ? 'hidden' : undefined} onValueChange={value => {
              if (value === 'all' && detail.consultation !== undefined) {
                setInvestigationTabOverride({ caseId: detail.caseId, mode: 'all' })
                return
              }
              if (value === 'laboratory' || value === 'imaging' || value === 'examination' || (value === 'pathology' && !pathologyDisabled)) {
                setInvestigationTabOverride({ caseId: detail.caseId, mode: 'category' })
                onSelectInvestigation(value)
              }
            }} value={activeInvestigationTab}>
              {(() => {
                const countInvestigationPending = (kind: 'laboratory' | 'imaging' | 'pathology' | 'examination'): number => {
                  const group = findOpenDraftGroup(changeset, 'investigation-batch', kind)
                  if (group === undefined) return 0
                  const adopted = Array.isArray(group.payload.items) ? group.payload.items.length : 0
                  const unadopted = countSafeUnadoptedDraftsInGroup(group)
                  return adopted + unadopted
                }
                const labPending = countInvestigationPending('laboratory')
                const imgPending = countInvestigationPending('imaging')
                const pathPending = pathologyDisabled ? 0 : countInvestigationPending('pathology')
                const examPending = countInvestigationPending('examination')
                const highFreqPending = labPending + examPending + imgPending
                const zh = locale === 'zh-CN'
                return (
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 pb-1">
                    <TabsList aria-label={zh ? '检查分类' : 'Investigation categories'} className="h-auto! max-w-full flex-wrap justify-start rounded-lg bg-muted/60 p-1">
                      {detail.consultation !== undefined ? (
                        <TabsTrigger aria-label={`${zh ? '全部高频' : 'All high-frequency'}${highFreqPending > 0 ? ` ${highFreqPending}` : ''}`} className="h-auto max-w-full flex-wrap gap-1.5 whitespace-normal" value="all">
                          <span>{zh ? '全部高频' : 'All high-frequency'}</span>
                          {highFreqPending > 0 ? <Badge className="px-1.5 tabular-nums" variant="secondary">{highFreqPending}</Badge> : null}
                        </TabsTrigger>
                      ) : null}
                      <TabsTrigger aria-label={`${zh ? '检验' : 'Laboratory'}${labPending > 0 ? ` ${labPending}` : ''}`} className="h-auto max-w-full flex-wrap gap-1.5 whitespace-normal" value="laboratory">
                        <span>{zh ? '检验' : 'Laboratory'}</span>
                        {labPending > 0 ? <Badge className="px-1.5 tabular-nums" variant="secondary">{labPending}</Badge> : null}
                      </TabsTrigger>
                      <TabsTrigger aria-label={`${zh ? '功能检查' : 'Functional examination'}${examPending > 0 ? ` ${examPending}` : ''}`} className="h-auto max-w-full flex-wrap gap-1.5 whitespace-normal" value="examination">
                        <span>{zh ? '功能检查' : 'Functional examination'}</span>
                        {examPending > 0 ? <Badge className="px-1.5 tabular-nums" variant="secondary">{examPending}</Badge> : null}
                      </TabsTrigger>
                      <TabsTrigger aria-label={`${zh ? '放射检查' : 'Radiology'}${imgPending > 0 ? ` ${imgPending}` : ''}`} className="h-auto max-w-full flex-wrap gap-1.5 whitespace-normal" value="imaging">
                        <span>{zh ? '放射检查' : 'Radiology'}</span>
                        {imgPending > 0 ? <Badge className="px-1.5 tabular-nums" variant="secondary">{imgPending}</Badge> : null}
                      </TabsTrigger>
                      {pathologyDisabled ? null : (
                        <TabsTrigger aria-label={`${zh ? '病理会诊' : 'Pathology'}${pathPending > 0 ? ` ${pathPending}` : ''}`} className="h-auto max-w-full flex-wrap gap-1.5 whitespace-normal" value="pathology">
                          <span>{zh ? '病理会诊' : 'Pathology'}</span>
                          {pathPending > 0 ? <Badge className="px-1.5 tabular-nums" variant="secondary">{pathPending}</Badge> : null}
                        </TabsTrigger>
                      )}
                    </TabsList>
                  </div>
                )
              })()}
              {detail.consultation !== undefined ? (
                <TabsContent value="all"><DoctorDraftScope caseId={detail.caseId} kind="laboratory" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['laboratory'] ?? 0} locale={locale}>
                  <SubmittingFieldset disabled={preparation?.submitting('laboratory') === true}><OutpatientUnifiedInvestigationPanel
                    actionContext={investigationActionContext}
                    active={activeSection === 'laboratory' && !orderingCollapsed && activeInvestigationTab === 'all'}
                    detail={detail}
                    imagingActions={imagingActions}
                    key={`unified-investigation:${detail.caseId}:${agentDraftHydrationRevisions.laboratory ?? 0}`}
                    laboratoryActions={laboratoryRequestActions}
                    laboratoryCatalog={laboratoryCatalog}
                    locale={locale}
                    messages={messages}
                    onOpenPathology={pathologyDisabled ? undefined : () => {
                      setInvestigationTabOverride({ caseId: detail.caseId, mode: 'category' })
                      onSelectInvestigation('pathology')
                    }}
                    onSelectRequest={(category, id) => onSelectInvestigationRequest(category, id)}
                    orderGate={orderGate}
                    pathologyDisabled={pathologyDisabled}
                    readOnly={clinicalReadOnly}
                    recommendationRevision={recommendationRevision}
                    recommendationScope={recommendationScope}
                    referenceSearch={referenceCatalogSearches.laboratory}
                    selectedReportId={investigationView.reportId}
                    showCorrection={correctionTarget === 'laboratory'}
                  /></SubmittingFieldset>
                </DoctorDraftScope></TabsContent>
              ) : null}
              <TabsContent value="laboratory"><DoctorDraftScope caseId={detail.caseId} kind="laboratory" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['laboratory'] ?? 0} locale={locale}>
                <SubmittingFieldset disabled={preparation?.submitting('laboratory') === true}><LaboratoryPage
                  actionContext={investigationActionContext}
                  actions={laboratoryRequestActions}
                  recommendationScope={recommendationScope}
                  recommendationRevision={recommendationRevision}
                  catalogError={catalog.error}
                  catalogPending={catalog.isPending}
                  detail={detail}
                  elementId={encounterCompletionTargetElementIds.laboratory}
                  indicationCode={indicationCode}
                  issueLegacyOrderError={issueOrderError}
                  issueLegacyOrderPending={issueOrderPending}
                  laboratoryCatalog={laboratoryCatalog}
                  laboratoryItemId={laboratoryItemId}
                  key={`laboratory:${detail.caseId}:${agentDraftHydrationRevisions.laboratory ?? 0}`}
                  locale={locale}
                  messages={messages}
                  onIndicationChange={onIndicationChange}
                  onIssueLegacyOrder={onIssueOrder}
                  onLaboratoryItemChange={onLaboratoryItemChange}
                  orderGate={orderGate}
                  readOnly={clinicalReadOnly}
                  referenceSearch={referenceCatalogSearches.laboratory}
                  editDraft={(agentDraftHydrationRevisions.laboratory ?? 0) > 0}
                  active={activeSection === 'laboratory' && !orderingCollapsed && activeInvestigationTab === 'laboratory'}
                  selectedRequestId={investigationView.selected.laboratory}
                  onSelectRequest={id => onSelectInvestigationRequest('laboratory', id)}
                  selectedReportId={investigationView.reportId}
                  showCorrection={correctionTarget === 'laboratory'}
                /></SubmittingFieldset>
              </DoctorDraftScope></TabsContent>
              <TabsContent value="imaging"><DoctorDraftScope caseId={detail.caseId} kind="imaging" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['imaging'] ?? 0} locale={locale}>
                <SubmittingFieldset disabled={preparation?.submitting('imaging') === true}><ImagingPage
                  actionContext={investigationActionContext}
                  actions={imagingActions}
                  recommendationScope={recommendationScope}
                  recommendationRevision={recommendationRevision}
                  active={activeSection === 'laboratory' && !orderingCollapsed && activeInvestigationTab === 'imaging'}
                  caseId={detail.caseId}
                  elementId={encounterCompletionTargetElementIds.imaging}
                  encounter={detail.encounter}
                  key={`imaging:${detail.caseId}:${agentDraftHydrationRevisions.imaging ?? 0}`}
                  locale={locale}
                  orderGate={orderGate}
                  readOnly={clinicalReadOnly}
                  state={detail.imagingRequests}
                  editDraft={(agentDraftHydrationRevisions.imaging ?? 0) > 0}
                  selectedRequestId={investigationView.selected.imaging}
                  onSelectRequest={id => onSelectInvestigationRequest('imaging', id)}
                  selectedReportId={investigationView.reportId}
                /></SubmittingFieldset>
              </DoctorDraftScope></TabsContent>
              <TabsContent value="examination"><ExaminationPage detail={detail} locale={locale} readOnly={clinicalReadOnly} active={activeSection === 'laboratory' && !orderingCollapsed && activeInvestigationTab === 'examination'} elementId={encounterCompletionTargetElementIds.examination} actionContext={investigationActionContext} orderGate={orderGate} recommendationScope={recommendationScope} selectedRequestId={investigationView.selected.examination} onSelectRequest={id => onSelectInvestigationRequest('examination', id)} key={`examination:${detail.caseId}:${agentDraftHydrationRevisions.examination ?? 0}`} /></TabsContent>
              {pathologyDisabled ? null : (
                <TabsContent keepMounted value="pathology"><DoctorDraftScope caseId={detail.caseId} kind="pathology" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['pathology'] ?? 0} locale={locale}>
                  <SubmittingFieldset disabled={preparation?.submitting('pathology') === true}><PathologyPage
                    actionContext={investigationActionContext}
                    actions={pathologyActions}
                    recommendationScope={recommendationScope}
                    recommendationRevision={recommendationRevision}
                    active={activeSection === 'laboratory' && !orderingCollapsed && activeInvestigationTab === 'pathology'}
                    caseId={detail.caseId}
                    elementId={encounterCompletionTargetElementIds.pathology}
                    encounter={detail.encounter}
                    key={`pathology:${detail.caseId}:${agentDraftHydrationRevisions.pathology ?? 0}`}
                    locale={locale}
                    orderGate={orderGate}
                    readOnly={clinicalReadOnly}
                    state={detail.pathologyRequests}
                    editDraft={(agentDraftHydrationRevisions.pathology ?? 0) > 0}
                    selectedRequestId={investigationView.selected.pathology}
                    onSelectRequest={id => onSelectInvestigationRequest('pathology', id)}
                    selectedReportId={investigationView.reportId}
                  /></SubmittingFieldset>
                </DoctorDraftScope></TabsContent>
              )}
            </Tabs>
          </DoctorCasePanel>

          <DoctorCasePanel keepMounted={detail.consultation !== undefined && visited.prescription} value="prescription"><DoctorDraftScope caseId={detail.caseId} kind="prescription" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['prescription'] ?? 0} locale={locale}>
            {changesetController ? <ClinicalDownstreamReturns controller={changesetController} locale={locale} readOnly={clinicalReadOnly}
              groups={changeset?.groups.filter(group => group.groupKind === 'prescription-sheet' || group.groupKind === 'medication-conclusion')} /> : null}
            {detail.consultation === undefined || catalog.isPending ? (
              detail.consultation === undefined ? revisitWorkflow : <Skeleton className="h-72 w-full" />
            ) : catalog.isError ? (
              <ErrorAlert
                message={getWorkspaceErrorMessage(catalog.error, messages)}
                title={getWorkspaceErrorTitle(catalog.error, messages, messages.consultationUnavailable)}
              />
            ) : catalog.data.prescriptionConclusionSupported ? (
              <SubmittingFieldset disabled={preparation?.submitting('prescription') === true}><PrescriptionPage
                actions={prescriptionActions}
                recommendationScope={recommendationScope}
                recommendationRevision={recommendationRevision}
                allowWithdrawal={(canWrite && !clinicalReadOnly) || (canPostCompleteCorrection && correctionTarget === 'medication-conclusion')}
                catalog={catalog.data.medications}
                detail={detail}
                elementId={encounterCompletionTargetElementIds['medication-conclusion']}
                key={`medication-conclusion:${detail.caseId}:${agentDraftHydrationRevisions.prescription ?? 0}`}
                locale={locale}
                messages={messages}
                onReviseRecord={clinicalReadOnly ? undefined : reviseRecordForMedication}
                orderGate={orderGate}
                readOnly={clinicalReadOnly}
                referenceSearch={referenceCatalogSearches.medications}
              /></SubmittingFieldset>
            ) : null}
          </DoctorDraftScope></DoctorCasePanel>
        </WorkspaceTabs>

        {detail.consultation === undefined ? null : (
          <FloatingConsultationWidget
            action={{
              ...consultationAction,
              onOpenReport: reference => {
                const reportId = reference?.split('/')[1]
                const categories = ['laboratory', 'imaging', 'pathology', 'examination'] as const
                for (const category of reportId === undefined ? [] : categories) {
                  const requests = caseInvestigationRequests(detail)[category]
                  const request = requests?.find(item => item.report?.diagnosticReportId === reportId
                    || item.previousReports.some(report => report.diagnosticReportId === reportId))
                  if (request !== undefined) {
                    if (reportId && request.report?.diagnosticReportId === reportId && investigationActionContext?.onRead) {
                      return investigationActionContext.onRead(reportId)
                    }
                    setInvestigationTabOverride({ caseId: detail.caseId, mode: 'category' })
                    onSelectInvestigation(category, request.id, reportId)
                    setOrderingOpenFor(detail.caseId)
                    break
                  }
                }
                setActiveSection('laboratory')
              },
            }}
            caseId={detail.caseId}
            grantTarget={consultationAction.participate ? { encounterId: detail.encounter.id, scope: recommendationScope } : undefined}
            consultation={detail.consultation}
            documentUpdateCount={Object.keys(clinicalDocumentUpdates.fields).length}
            locale={locale}
            messages={messages}
            onOpenRecord={() => setActiveSection('record')}
            patientBirthDate={detail.patient.birthDate}
            patientGender={detail.patient.gender}
            patientName={detail.patient.name}
            pillContainer={pillContainer}
            readOnly={clinicalReadOnly}
          />
        )}
      </div>
    </DoctorCaseLayout>
  )
}
