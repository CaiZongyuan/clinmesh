import { ExaminationPage } from './examination-page.tsx'
import { resolveOutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import { doctorCaseSectionSchema, type DoctorCaseSection } from '@clinmesh/contracts/agent'
import type { AmbientClinicalDocumentFieldKey } from '@clinmesh/contracts/agent-sessions'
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
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { CheckCircleIcon, CheckIcon, ClipboardPenIcon, FileSignatureIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  getClinicalCatalog,
  previewClinicalSign
} from '../../shell/api-client.ts'
import {
  type CompletedCaseCorrectionTarget
} from './doctor-completed-cases.tsx'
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
  type ClinicalDocumentPageActions,
  type ClinicalDocumentPaperMeta,
} from './clinical-document-page.tsx'
import { type ClinicalDocumentUpdates } from './clinical-document-updates.tsx'
import { useRefetchDiseasePacksOnChange } from '../cds/index.ts'
import { DoctorAssistantSummary, readyRecommendationCount } from './doctor-assistant-summary.tsx'
import { type ConsultationPageAction } from './consultation-page.tsx'
import { DiagnosisPage, type DiagnosisPageActions } from './diagnosis-page.tsx'
import { FloatingConsultationWidget } from './floating-consultation-widget.tsx'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import {
  scheduleConfirmTargetHighlight,
  scheduleTransientDomHighlight,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import { doctorCaseStatusLabel } from './doctor-case-status.ts'
import { caseDetailSectionByCompletionTarget, caseInvestigationRequests, encounterCompletionTargetElementIds, ErrorAlert, usesStructuredClinicalDocument, type DoctorAgentDraftHydrationRevisions, type InvestigationCategory, type InvestigationView } from './doctor-case-support.tsx'
import { DoctorDraftScope, DoctorDraftField as Field } from './doctor-draft-fields.tsx'
import { useDoctorPreparation } from './doctor-preparation-state.tsx'
import { RevisitEditor } from './doctor-revisit-editor.tsx'
import { ImagingPage, type ImagingPageActions } from './imaging-page.tsx'
import { useManualExaminationDrafts, useManualInvestigationDrafts, useOrderSetExamDraft } from './investigation-draft-storage.ts'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import {
  LaboratoryPage,
  type LaboratoryPageActions
} from './laboratory-page.tsx'
import { PathologyPage, type PathologyPageActions } from './pathology-page.tsx'
import { PatientBanner } from './patient-summary.tsx'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import { buildOutpatientClinicalScoreRevision, OutpatientClinicalScoresDisclosure } from '../cds/index.ts'
import { DoctorHistoryPanel } from './doctor-history-panel.tsx'
import { buildOutpatientTabPendingTooltip } from './outpatient-tab-pending.ts'
import { PrescriptionPage, type PrescriptionPageActions } from './prescription-page.tsx'
import { DoctorCaseLayout, DoctorCasePanel } from './responsive-layout.tsx'

export function CaseDetail({
  investigationActionContext,
  patientActions,
  clinicalDocumentUpdates,
  onCompletionNavigateChange,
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
  onRevertAmbientField,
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
  investigationActionContext?: OutpatientInvestigationActionContext | undefined
  patientActions: ReactNode
  clinicalDocumentUpdates: ClinicalDocumentUpdates
  agentDraftHydrationRevisions: DoctorAgentDraftHydrationRevisions
  recommendationScope: string
  recommendationRevision: string
  catalog: ReturnType<typeof useQuery<Awaited<ReturnType<typeof getClinicalCatalog>>>>
  clinicalDocumentActions: ClinicalDocumentPageActions
  completion: UseQueryResult<EncounterCompletionPreview, Error>
  onCompletionNavigateChange?: (navigate: (target: EncounterCompletionTarget) => void) => void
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
  onRevertAmbientField?: ((field: AmbientClinicalDocumentFieldKey, previousValue: string, updatedAt?: string) => void) | undefined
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
  const readOnly = detail.encounter.status !== 'in-progress'
  const visitNotStarted = detail.status === 'awaiting-doctor'
  const clinicalReadOnly = readOnly || visitNotStarted
  const preparation = useDoctorPreparation()
  const labDrafts = useManualInvestigationDrafts(JSON.stringify([recommendationScope, detail.caseId, detail.encounter.id, 'laboratory']), 'laboratory')
  const manualLabIds = new Set(labDrafts.rows.flatMap(({ value }) => value.kind === 'laboratory' ? [value.catalogItemId] : []))
  const imagingDrafts = useManualInvestigationDrafts(JSON.stringify([recommendationScope, detail.caseId, detail.encounter.id, 'imaging']), 'imaging')
  const manualImagingIds = new Set(imagingDrafts.rows.flatMap(({ value }) => value.kind === 'imaging' ? [value.serviceId] : []))
  const pathologyDrafts = useManualInvestigationDrafts(JSON.stringify([recommendationScope, detail.caseId, detail.encounter.id, 'pathology']), 'pathology')
  const manualPathologyIds = new Set(pathologyDrafts.rows.flatMap(({ value }) => value.kind === 'pathology' ? [value.serviceId] : []))
  const examDrafts = useManualExaminationDrafts(JSON.stringify([recommendationScope, detail.caseId, detail.encounter.id, 'examination']))
  const orderSetExamDraft = useOrderSetExamDraft(detail.caseId, detail.encounter.id)
  const manualExamIds = new Set([
    ...examDrafts.rows.map(row => row.value.serviceId),
    ...(orderSetExamDraft.value !== null ? [orderSetExamDraft.value.serviceId] : []),
  ])
  const sectionView = useWorkspaceCardView('doctor-case-section')
  const parsedSection = doctorCaseSectionSchema.safeParse(sectionView.tab)
  const activeSection = parsedSection.success && parsedSection.data !== 'consultation' ? parsedSection.data : 'record'
  const labPack = usePackPanelSupport({
    caseId: detail.caseId,
    enabled: !clinicalReadOnly && activeSection === 'laboratory',
    kind: 'laboratory',
    revision: recommendationRevision,
    scope: recommendationScope,
  })
  const examPack = usePackPanelSupport({
    caseId: detail.caseId,
    enabled: !clinicalReadOnly && activeSection === 'laboratory',
    kind: 'examination',
    revision: recommendationRevision,
    scope: recommendationScope,
  })
  const floatingConsultationExpanded = useFloatingConsultationStore(state => state.expanded)
  const showFloatingConsultationPill = detail.consultation !== undefined && !floatingConsultationExpanded && pillContainer === undefined
  useRefetchDiseasePacksOnChange({ caseId: detail.caseId, kind: 'outpatient' }, recommendationScope, activeSection)
  const setActiveSection = useCallback((section: DoctorCaseSection) => sectionView.setTab(section), [sectionView.setTab])
  const [openRecordRevisionNonce, setOpenRecordRevisionNonce] = useState(0)
  const orderGate = resolveOutpatientOrderPrerequisiteGate(detail, setActiveSection)
  const reviseRecordForMedication = useCallback((summaryLine: string) => {
    const trimmedSummary = summaryLine.trim()
    if (trimmedSummary.length > 0 && !workingClinicalDocument.disposition.includes(trimmedSummary)) {
      const currentDisposition = workingClinicalDocument.disposition.trim()
      const nextDocument: ClinicalDocumentContent = {
        ...workingClinicalDocument,
        disposition: currentDisposition.length === 0
          ? trimmedSummary
          : `${currentDisposition}\n${trimmedSummary}`,
      }
      onClinicalDocumentChange(nextDocument)
      clinicalDocumentActions.save?.onSubmit(nextDocument)
    }
    setOpenRecordRevisionNonce(current => current + 1)
    setActiveSection('record')
  }, [clinicalDocumentActions.save, onClinicalDocumentChange, setActiveSection, workingClinicalDocument])
  const [pendingNavigation, setPendingNavigation] = useState<{
    source: 'checklist' | 'correction'
    target: EncounterCompletionTarget
  }>()
  const detailRoot = useRef<HTMLDivElement>(null)
  const flashFieldTimerRef = useRef<number | null>(null)
  const confirmHighlightCleanupRef = useRef<(() => void) | null>(null)
  const locateTargetRequest = useConsultationAmbientStore(state => state.locateTargetRequest)
  useEffect(() => {
    if (locateTargetRequest === null || locateTargetRequest.caseId !== detail.caseId) return
    if (locateTargetRequest.target === 'inpatient-referral' || locateTargetRequest.target === 'complete-encounter') {
      return
    }
    useConsultationAmbientStore.getState().clearLocateTargetRequest(locateTargetRequest.nonce)
    const targetSection: DoctorCaseSection = locateTargetRequest.target === 'guidelines'
      ? 'record'
      : locateTargetRequest.target
    setActiveSection(targetSection)
    const hasSignedRecord = (detail.clinicalDocument?.signed.length ?? 0) > 0
    if (targetSection === 'record' && !clinicalReadOnly && hasSignedRecord) {
      setOpenRecordRevisionNonce(current => current + 1)
    }
    const targetField = locateTargetRequest.field
    if (targetField !== undefined) {
      scheduleTransientDomHighlight({
        timerRef: flashFieldTimerRef,
        setActive: () => useConsultationAmbientStore.getState().setFlashingField(detail.caseId, targetField),
        clearActive: () => useConsultationAmbientStore.getState().setFlashingField(detail.caseId, null),
        resolveElement: () => detailRoot.current?.querySelector<HTMLElement>(
          `[data-clinical-document-field="${targetField}"]`,
        ),
      })
      return
    }
    if (locateTargetRequest.highlightConfirm) {
      const findVisible = (selector: string): HTMLElement | null => {
        const root = detailRoot.current ?? document
        const candidates = root.querySelectorAll<HTMLElement>(selector)
        for (const el of candidates) {
          if (el.closest('[hidden]') === null) return el
        }
        return null
      }
      scheduleConfirmTargetHighlight({
        cleanupRef: confirmHighlightCleanupRef,
        resolveElement: () => {
          if (targetSection === 'record') {
            return hasSignedRecord
              ? (document.querySelector<HTMLElement>('[data-clinical-confirm-target="sign-emr-revision"]')
                ?? document.querySelector<HTMLElement>('[data-clinical-confirm-target="sign-emr"]'))
              : document.querySelector<HTMLElement>('[data-clinical-confirm-target="sign-emr"]')
          }
          if (targetSection === 'diagnosis') {
            return findVisible('[data-clinical-confirm-target="confirm-diagnosis"]')
              ?? detailRoot.current?.querySelector<HTMLElement>(`#${encounterCompletionTargetElementIds.diagnosis}`)
          }
          if (targetSection === 'laboratory') {
            return findVisible('[data-clinical-confirm-target="issue-investigations"]')
          }
          if (targetSection === 'prescription') {
            return findVisible('[data-clinical-confirm-target="issue-prescription"]')
              ?? detailRoot.current?.querySelector<HTMLElement>(`#${encounterCompletionTargetElementIds['medication-conclusion']}`)
          }
          return null
        },
      })
    }
  }, [clinicalReadOnly, detail.caseId, detail.clinicalDocument?.signed.length, locateTargetRequest, setActiveSection])
  useEffect(() => () => {
    if (flashFieldTimerRef.current !== null) {
      window.clearTimeout(flashFieldTimerRef.current)
      flashFieldTimerRef.current = null
    }
    confirmHighlightCleanupRef.current?.()
    confirmHighlightCleanupRef.current = null
  }, [])
  const correctionNavigationKey = useRef<string | undefined>(undefined)
  const navigateInvestigationTarget = useCallback((target: EncounterCompletionTarget): void => {
    if (target === 'laboratory' || target === 'imaging' || target === 'pathology' || target === 'examination') {
      const requests = caseInvestigationRequests(detail)[target]
      const selected = requests?.find(request => request.status === 'reported')
        ?? requests?.find(request => request.report !== undefined)
        ?? requests?.[0]
      onSelectInvestigation(target, selected?.id)
    }
  }, [detail.laboratoryRequests, detail.imagingRequests, detail.pathologyRequests, detail.examinationRequests, onSelectInvestigation])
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
    const target = detailRoot.current?.querySelector<HTMLElement>(
      `#${encounterCompletionTargetElementIds[pendingNavigation.target]}`,
    )
    if (target === null || target === undefined) return
    target.focus()
    target.scrollIntoView?.({ block: 'start' })
    if (pendingNavigation.source === 'correction') onCorrectionNavigationHandled()
    setPendingNavigation(undefined)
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
                  <Button disabled={signPending} onClick={onSign} type="button">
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

  return (
    <DoctorCaseLayout>
      <div
        ref={detailRoot}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        data-consultation-pill-active={showFloatingConsultationPill ? '' : undefined}
      >
        <PatientBanner
          patientActions={patientActions}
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

        {clinicalReadOnly ? null : (
          <SectionErrorBoundary
            locale={locale}
            resetKey={detail.caseId}
            sectionLabel={locale === 'zh-CN' ? '既往病史面板' : 'Clinical history panel'}
            variant="inline"
          >
            <DoctorHistoryPanel key={detail.caseId} caseId={detail.caseId} scope={recommendationScope} locale={locale} />
          </SectionErrorBoundary>
        )}

        {overviewWorkflow === null ? null : (
          <div className="shrink-0 border-b p-4">{overviewWorkflow}</div>
        )}

        <WorkspaceTabs id="doctor-case-section" locale={locale} value={activeSection}
          onValueChange={value => {
            const section = doctorCaseSectionSchema.safeParse(value)
            if (section.success && section.data !== 'consultation') setActiveSection(section.data)
          }}
          items={[
            { value: 'record', label: messages.medicalRecord },
            { value: 'diagnosis', label: messages.diagnosis },
            { value: 'laboratory', label: messages.laboratoryAndExamination },
            { value: 'prescription', label: messages.prescription },
          ].map(item => {
            const pendingItems = completion.data?.items.filter(check => check.status === 'incomplete'
              && caseDetailSectionByCompletionTarget[check.target] === item.value) ?? []
            const pending = pendingItems.length
            const hasInvestigationActivity = (detail.laboratoryRequests?.requests.some(r => r.status !== 'cancelled') ?? detail.report !== undefined)
              || (detail.examinationRequests?.requests.some(r => r.status !== 'cancelled') ?? false)
              || (detail.imagingRequests?.requests.some(r => r.status !== 'cancelled') ?? false)
              || (detail.pathologyRequests?.requests.some(r => r.status !== 'cancelled') ?? false)
            const known = item.value === 'laboratory'
              ? completion.data !== undefined && hasInvestigationActivity
              : completion.data !== undefined
            const pendingTooltip = buildOutpatientTabPendingTooltip({
              detail,
              incompleteItems: pendingItems,
              isActive: item.value === activeSection,
              locale,
              sectionLabel: item.label,
              workingClinicalDocument,
            })
            return {
              value: item.value,
              label: item.label,
              ...(completion.data !== undefined ? { count: pending } : {}),
              ...(pendingTooltip === undefined ? {} : { pendingTooltip }),
              status: item.value === activeSection ? 'current' : !known || pending > 0 ? 'pending' : 'completed',
            }
          })}>

          <span id="clinical-document-update-notice" className="sr-only" role="status">
            {Object.keys(clinicalDocumentUpdates.fields).length === 0 ? '' : messages.clinicalDocumentHasUpdates}
          </span>
          {Object.keys(clinicalDocumentUpdates.fields).length === 0 ? null : <Button className="self-start" onClick={() => setActiveSection('record')} size="sm" type="button" variant="ghost">
            {messages.medicalRecord} · {messages.clinicalDocumentUpdatesShort}
          </Button>}

          <DoctorCasePanel value="record"><DoctorDraftScope caseId={detail.caseId} kind="record" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['record'] ?? 0} locale={locale}>
            <div className="flex flex-col gap-4">
              <div className="min-w-0">
                {visitNotStarted ? (
                  <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-4 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{locale === 'zh-CN' ? '待接诊患者摘要' : 'Awaiting visit summary'}</span>
                      <Badge variant="outline">{messages.status_awaitingDoctor}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {detail.presentation?.summary ?? detail.triage?.chiefComplaint ?? (locale === 'zh-CN' ? '已完成分诊登记，点击底部「开始首诊」进入问诊与病历书写。' : 'Triage recorded. Click Start first visit in the bottom action bar to begin.')}
                    </p>
                  </div>
                ) : !usesStructuredClinicalDocument(detail) ? firstVisitRecord : (
                  <ClinicalDocumentPage
                    actions={clinicalDocumentActions}
                    allowRevision={!clinicalReadOnly || correctionTarget === 'clinical-document'}
                    defaultRevisionOpen={correctionTarget === 'clinical-document'}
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
                    onOpenDiagnosis={() => setActiveSection('diagnosis')}
                    onRevertAmbientField={onRevertAmbientField}
                    paperMeta={paperMeta}
                    workingDocument={workingClinicalDocument}
                  />
                )}
              </div>
            </div>
          </DoctorDraftScope></DoctorCasePanel>

          <DoctorCasePanel keepMounted={detail.consultation !== undefined} value="diagnosis"><DoctorDraftScope caseId={detail.caseId} kind="diagnosis" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['diagnosis'] ?? 0} locale={locale}>
            {detail.consultation === undefined ? revisitWorkflow : catalog.isPending ? (
              <Skeleton className="h-72 w-full" />
            ) : catalog.isError ? (
              <ErrorAlert
                message={getWorkspaceErrorMessage(catalog.error, messages)}
                title={getWorkspaceErrorTitle(catalog.error, messages, messages.consultationUnavailable)}
              />
            ) : (
              <fieldset className="min-w-0 border-0 p-0" disabled={preparation?.submitting('diagnosis') === true}><DiagnosisPage
                actions={diagnosisActions}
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
              </SectionErrorBoundary></fieldset>
            )}
          </DoctorDraftScope></DoctorCasePanel>

          <DoctorCasePanel value="laboratory">
            <Tabs onValueChange={value => { if (value === 'laboratory' || value === 'imaging' || value === 'pathology' || value === 'examination') onSelectInvestigation(value) }} value={investigationView.category}>
              {(() => {
                const labIssued = detail.laboratoryRequests?.requests.filter(r => r.status !== 'cancelled').length ?? (detail.report === undefined ? 0 : 1)
                const labPackPendingIds = new Set(
                  labPack.rows.flatMap(row => (
                    row.state === 'pending'
                    && !row.tipOnly
                    && row.value?.kind === 'laboratory'
                    && !manualLabIds.has(row.value.catalogItemId)
                      ? [row.value.catalogItemId]
                      : []
                  )),
                )
                const labCoveredIds = new Set([...manualLabIds, ...labPackPendingIds])
                const labPending = manualLabIds.size
                  + labPackPendingIds.size
                  + (detail.laboratoryRequests?.draft !== undefined && !labCoveredIds.has(detail.laboratoryRequests.draft.catalogItemId) ? 1 : 0)
                  + (preparation ? readyRecommendationCount(preparation.jobs.laboratory, detail, preparation.preferences('laboratory'), labCoveredIds) : 0)
                const imgIssued = detail.imagingRequests?.requests.filter(r => r.status !== 'cancelled').length ?? 0
                const imgPending = manualImagingIds.size
                  + (detail.imagingRequests?.draft !== undefined && !manualImagingIds.has(detail.imagingRequests.draft.service.id) ? 1 : 0)
                  + (preparation ? readyRecommendationCount(preparation.jobs.imaging, detail, preparation.preferences('imaging'), manualImagingIds) : 0)
                const pathIssued = detail.pathologyRequests?.requests.filter(r => r.status !== 'cancelled').length ?? 0
                const pathPending = manualPathologyIds.size
                  + (detail.pathologyRequests?.draft !== undefined && !manualPathologyIds.has(detail.pathologyRequests.draft.service.id) ? 1 : 0)
                  + (preparation ? readyRecommendationCount(preparation.jobs.pathology, detail, preparation.preferences('pathology'), manualPathologyIds) : 0)
                const examIssued = detail.examinationRequests?.requests.filter(r => r.status !== 'cancelled').length ?? 0
                const examPackPendingIds = new Set(
                  examPack.rows.flatMap(row => (
                    row.state === 'pending'
                    && !row.tipOnly
                    && row.examinationOrder !== undefined
                    && !manualExamIds.has(row.examinationOrder.serviceId)
                      ? [row.examinationOrder.serviceId]
                      : []
                  )),
                )
                const examCoveredIds = new Set([...manualExamIds, ...examPackPendingIds])
                const examPending = manualExamIds.size
                  + examPackPendingIds.size
                  + (detail.examinationRequests?.draft !== undefined && !examCoveredIds.has(detail.examinationRequests.draft.service.id) ? 1 : 0)
                const allActiveRequests = [
                  ...(detail.laboratoryRequests?.requests ?? []),
                  ...(detail.examinationRequests?.requests ?? []),
                  ...(detail.imagingRequests?.requests ?? []),
                  ...(detail.pathologyRequests?.requests ?? []),
                ].filter(r => r.status !== 'cancelled' && (r.report !== undefined || r.status === 'reported' || r.status === 'acknowledged'))
                const reviewedReports = allActiveRequests.filter(r => r.status === 'acknowledged' || r.report?.acknowledgement !== undefined).length
                const zh = locale === 'zh-CN'
                const subBadgeText = (pendingCount: number, issuedCount: number) => zh
                  ? `待开 ${pendingCount} · 已开 ${issuedCount}`
                  : `${pendingCount} pending · ${issuedCount} issued`
                const categoryTabClassName = 'h-full min-h-9 w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 px-2 py-1.5 whitespace-normal'
                return (
                  <div className="flex min-w-0 flex-col gap-1.5 pb-1">
                    <TabsList aria-label={zh ? '检查分类' : 'Investigation categories'} className="grid h-auto! w-full max-w-full grid-cols-2 items-stretch gap-1 rounded-lg bg-muted/60 p-1 @min-[720px]/case-content:grid-cols-4">
                      <TabsTrigger aria-label={`${zh ? '检验' : 'Laboratory'} ${detail.laboratoryRequests?.requests.length ?? (detail.report === undefined ? 0 : 1)}`} className={categoryTabClassName} value="laboratory">{zh ? '检验' : 'Laboratory'} <Badge className="px-1.5 tabular-nums" variant="secondary"><span aria-hidden="true">{subBadgeText(labPending, labIssued)}</span><span className="sr-only">{detail.laboratoryRequests?.requests.length ?? (detail.report === undefined ? 0 : 1)}</span></Badge></TabsTrigger>
                      <TabsTrigger aria-label={`${zh ? '放射检查' : 'Radiology'} ${detail.imagingRequests?.requests.length ?? 0}`} className={categoryTabClassName} value="imaging">{zh ? '放射检查' : 'Radiology'} <Badge className="px-1.5 tabular-nums" variant="secondary"><span aria-hidden="true">{subBadgeText(imgPending, imgIssued)}</span><span className="sr-only">{detail.imagingRequests?.requests.length ?? 0}</span></Badge></TabsTrigger>
                      <TabsTrigger aria-label={`${zh ? '病理会诊' : 'Pathology'} ${detail.pathologyRequests?.requests.length ?? 0}`} className={categoryTabClassName} value="pathology">{zh ? '病理会诊' : 'Pathology'} <Badge className="px-1.5 tabular-nums" variant="secondary"><span aria-hidden="true">{subBadgeText(pathPending, pathIssued)}</span><span className="sr-only">{detail.pathologyRequests?.requests.length ?? 0}</span></Badge></TabsTrigger>
                      <TabsTrigger aria-label={`${zh ? '功能检查' : 'Functional examination'} ${examIssued}`} className={categoryTabClassName} value="examination">{zh ? '功能检查' : 'Functional examination'} <Badge className="px-1.5 tabular-nums" variant="secondary"><span aria-hidden="true">{subBadgeText(examPending, examIssued)}</span><span className="sr-only">{examIssued}</span></Badge></TabsTrigger>
                    </TabsList>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>
                        {zh
                          ? '切换至各分类并查看报告后将自动标记已阅'
                          : 'Reports are automatically acknowledged when viewed'}
                      </span>
                      <span className="tabular-nums">
                        {zh
                          ? `必需报告审阅进度：${reviewedReports}/${allActiveRequests.length} 已阅`
                          : `Required report review: ${reviewedReports}/${allActiveRequests.length} reviewed`}
                      </span>
                    </div>
                  </div>
                )
              })()}
              <TabsContent keepMounted value="laboratory"><DoctorDraftScope caseId={detail.caseId} kind="laboratory" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['laboratory'] ?? 0} locale={locale}>
                <fieldset className="min-w-0 border-0 p-0" disabled={preparation?.submitting('laboratory') === true}><LaboratoryPage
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
                  active={activeSection === 'laboratory' && investigationView.category === 'laboratory'}
                  selectedRequestId={investigationView.selected.laboratory}
                  onSelectRequest={id => onSelectInvestigationRequest('laboratory', id)}
                  selectedReportId={investigationView.reportId}
                  showCorrection={correctionTarget === 'laboratory'}
                /></fieldset>
              </DoctorDraftScope></TabsContent>
              <TabsContent keepMounted value="imaging"><DoctorDraftScope caseId={detail.caseId} kind="imaging" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['imaging'] ?? 0} locale={locale}>
                <fieldset className="min-w-0 border-0 p-0" disabled={preparation?.submitting('imaging') === true}><ImagingPage
                  actionContext={investigationActionContext}
                  actions={imagingActions}
                  recommendationScope={recommendationScope}
                  recommendationRevision={recommendationRevision}
                  active={activeSection === 'laboratory' && investigationView.category === 'imaging'}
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
                /></fieldset>
              </DoctorDraftScope></TabsContent>
              <TabsContent keepMounted value="examination"><ExaminationPage detail={detail} locale={locale} readOnly={clinicalReadOnly} active={activeSection === 'laboratory' && investigationView.category === 'examination'} elementId={encounterCompletionTargetElementIds.examination} actionContext={investigationActionContext} orderGate={orderGate} recommendationRevision={recommendationRevision} recommendationScope={recommendationScope} selectedRequestId={investigationView.selected.examination} onSelectRequest={id => onSelectInvestigationRequest('examination', id)} key={`examination:${detail.caseId}:${agentDraftHydrationRevisions.examination ?? 0}`} /></TabsContent>
              <TabsContent keepMounted value="pathology"><DoctorDraftScope caseId={detail.caseId} kind="pathology" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['pathology'] ?? 0} locale={locale}>
                <fieldset className="min-w-0 border-0 p-0" disabled={preparation?.submitting('pathology') === true}><PathologyPage
                  actionContext={investigationActionContext}
                  actions={pathologyActions}
                  recommendationScope={recommendationScope}
                  recommendationRevision={recommendationRevision}
                  active={activeSection === 'laboratory' && investigationView.category === 'pathology'}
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
                /></fieldset>
              </DoctorDraftScope></TabsContent>
            </Tabs>
          </DoctorCasePanel>

          <DoctorCasePanel keepMounted={detail.consultation !== undefined} value="prescription"><DoctorDraftScope caseId={detail.caseId} kind="prescription" revision={clinicalReadOnly ? 0 : agentDraftHydrationRevisions['prescription'] ?? 0} locale={locale}>
            {detail.consultation === undefined || catalog.isPending ? (
              detail.consultation === undefined ? revisitWorkflow : <Skeleton className="h-72 w-full" />
            ) : catalog.isError ? (
              <ErrorAlert
                message={getWorkspaceErrorMessage(catalog.error, messages)}
                title={getWorkspaceErrorTitle(catalog.error, messages, messages.consultationUnavailable)}
              />
            ) : catalog.data.prescriptionConclusionSupported ? (
              <fieldset className="min-w-0 border-0 p-0" disabled={preparation?.submitting('prescription') === true}><PrescriptionPage
                actions={prescriptionActions}
                recommendationScope={recommendationScope}
                recommendationRevision={recommendationRevision}
                allowWithdrawal={!clinicalReadOnly || correctionTarget === 'medication-conclusion'}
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
              /></fieldset>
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
                    onSelectInvestigation(category, request.id, reportId)
                    break
                  }
                }
                setActiveSection('laboratory')
              },
            }}
            caseId={detail.caseId}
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
