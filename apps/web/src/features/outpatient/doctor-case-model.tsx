import { doctorCaseSectionSchema, type DoctorCaseSection } from '@clinmesh/contracts/agent'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { MedicationRoute } from '@clinmesh/contracts/medication-safety'
import {
  doctorQueueViewStatusGroups,
  type ClinicalDocumentContent,
  type DiagnosisDraftEntry,
  type DoctorCaseDetail,
  type DoctorQueueStatus,
  type EncounterCompletionPreview,
  type EncounterCompletionTarget,
  type LaboratoryRequest
} from '@clinmesh/contracts/his'
import { mergeDocumentText } from '@clinmesh/core/document-text'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useManualInvestigationDrafts } from './investigation-draft-storage.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiClientError,
  acknowledgeLaboratoryReport,
  cancelLaboratoryRequest,
  cancelStructuredClinicalDocumentSign,
  completeEncounter,
  confirmDiagnosis,
  confirmClinicalVisitKind,
  confirmNoMedication,
  correctLaboratoryReport,
  deleteLaboratoryRequestDraft,
  deletePrescriptionDraft,
  getClinicalCatalog,
  getDoctorCase,
  getDoctorQueue,
  getEncounterCompletion,
  issueLaboratoryOrder,
  issueLaboratoryRequest,
  issuePrescription,
  newIdempotencyKey,
  previewClinicalSign,
  previewStructuredClinicalDocumentSign,
  retryConsultationReply,
  reviseStructuredClinicalDocument,
  saveClinicalDocumentDraft,
  saveDiagnosisDraft,
  saveFirstVisitDraft,
  saveLaboratoryRequestDraft,
  savePrescriptionDraft,
  saveRevisitDraft,
  searchReferenceDiagnoses,
  searchReferenceLaboratory,
  searchReferenceMedications,
  sendConsultationMessage,
  signClinicalDocument,
  signStructuredClinicalDocument,
  startFirstVisit,
  startRevisit,
  withdrawNoMedication,
  withdrawPrescription
} from '../../shell/api-client.ts'
import { useWorkspaceCardView } from '../../shell/workspace-card-layout.tsx'
import { useConsultationAmbientStore } from '../../shell/consultation-ambient-store.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { invalidateDiseasePackSubjectQueries } from '../cds/index.ts'
import type { ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'
import { createWorkingClinicalDocument } from './clinical-document-content.ts'
import {
  type ClinicalDocumentRevisionInput,
  type ClinicalDocumentSignPreview
} from './clinical-document-page.tsx'
import { useClinicalDocumentUpdates } from './clinical-document-updates.tsx'
import { caseInvestigationRequests, isAwaitingResult, isLaboratoryRequestCatalogItemId, type DoctorAgentDraftHydrationRevisions, type DoctorAgentDraftKind, type DoctorCaseControllerProps, type InvestigationCategory, type InvestigationView, type ReferenceCatalogSearchParameters } from './doctor-case-support.tsx'
import { useImagingViewState } from './imaging-page.tsx'
import {
  type LaboratoryReportCorrectionInput
} from './laboratory-page.tsx'

export function useDoctorCaseModel({
  navigation,
  queueView,
  onQueueViewChange,
  correctionNavigation,
  locale,
  onCorrectionNavigationHandled,
  onSelectedCaseIdChange,
  selectedCaseId,
  session,
}: DoctorCaseControllerProps) {
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const scope = useMemo(() => [session.actor.workspaceId, session.actor.epoch, session.actor.actorId, session.actor.practitionerRoleId] as const,
    [session.actor.workspaceId, session.actor.epoch, session.actor.actorId, session.actor.practitionerRoleId])
  const [page, setPage] = useState(1)
  const [lastQueueView, setLastQueueView] = useState(queueView)
  if (lastQueueView !== queueView) {
    setLastQueueView(queueView)
    setPage(1)
  }
  const sectionView = useWorkspaceCardView('doctor-case-section')
  const parsedSection = doctorCaseSectionSchema.safeParse(sectionView.tab)
  const activeCaseSection = parsedSection.success && parsedSection.data !== 'consultation' ? parsedSection.data : 'record'
  const setActiveCaseSection = useCallback((section: DoctorCaseSection) => sectionView.setTab(section), [sectionView.setTab])
  const [completionNavigate, setCompletionNavigate] = useState<((target: EncounterCompletionTarget) => void) | undefined>()
  const setCompletionNavigateStable = useCallback(
    (navigate: (target: EncounterCompletionTarget) => void) => {
      setCompletionNavigate((current: ((target: EncounterCompletionTarget) => void) | undefined) =>
        current === navigate ? current : navigate)
    },
    [],
  )
  const caseDetailRoot = useRef<HTMLElement>(null)
  const [diagnosisReferenceSearch, setDiagnosisReferenceSearch] = useState<ReferenceCatalogSearchParameters>({
    enabled: false,
    page: 1,
    query: '',
  })
  const [laboratoryReferenceSearch, setLaboratoryReferenceSearch] = useState<ReferenceCatalogSearchParameters>({
    enabled: false,
    page: 1,
    query: '',
  })
  const [medicationReferenceSearch, setMedicationReferenceSearch] = useState<ReferenceCatalogSearchParameters>({
    enabled: false,
    page: 1,
    query: '',
  })
  const queueKey = ['doctor-queue', ...scope, page] as const
  const encounterCompletionScopeKey = ['encounter-completion', ...scope] as const
  const completedCaseListScopeKey = ['doctor-completed-cases', ...scope] as const
  const completedCaseDetailScopeKey = ['doctor-completed-case', ...scope] as const
  const queue = useQuery({
    queryFn: ({ signal }) => getDoctorQueue(signal, page),
    queryKey: queueKey,
    refetchInterval: query => query.state.data?.items.some(item => item.status === 'awaiting-report') === true
      ? 1_500
      : false,
  })
  const visibleQueue = useQuery({
    queryFn: ({ signal }) => getDoctorQueue(signal, page, queueView),
    queryKey: ['doctor-queue', ...scope, queueView, page],
    refetchInterval: query => query.state.data?.items.some(item => item.status === 'awaiting-report') === true
      ? 1_500
      : false,
  })
  const [laboratoryItemId, setLaboratoryItemId] = useState<string>()
  const [indicationCode, setIndicationCode] = useState('')
  const [workingClinicalDocuments, setWorkingClinicalDocuments] = useState<
    Record<string, ClinicalDocumentContent>
  >({})
  const clinicalDocumentBaselines = useRef<Record<string, {
    document: ClinicalDocumentContent
    persisted: ClinicalDocumentContent | undefined
    recordedAdditionIds: ReadonlySet<string>
    signedRevisionNumber: number
  }>>({})
  const [agentDraftHydrationRevisions, setAgentDraftHydrationRevisions] = useState<
    Record<string, DoctorAgentDraftHydrationRevisions>
  >({})
  const hydrateAgentDraft = useCallback((caseId: string, kind: DoctorAgentDraftKind): void => {
    setAgentDraftHydrationRevisions(current => ({
      ...current,
      [caseId]: {
        ...current[caseId],
        [kind]: (current[caseId]?.[kind] ?? 0) + 1,
      },
    }))
  }, [])
  const activeCaseId = selectedCaseId ?? visibleQueue.data?.items[0]?.caseId
  const activeCaseIdRef = useRef(activeCaseId)
  activeCaseIdRef.current = activeCaseId
  const [investigationSelection, setInvestigationSelection] = useState<InvestigationView>()
  const selectInvestigation = useCallback((category: InvestigationCategory, requestId?: string, reportId?: string): void => {
    if (activeCaseId === undefined || activeCaseIdRef.current !== activeCaseId) return
    setInvestigationSelection(previous => {
      const selected = previous?.caseId === activeCaseId ? previous.selected : {}
      return { caseId: activeCaseId, category, selected: requestId === undefined ? selected : { ...selected, [category]: requestId }, reportId }
    })
  }, [activeCaseId])
  const selectInvestigationRequest = useCallback((category: InvestigationCategory, requestId: string): void => {
    if (activeCaseId === undefined || activeCaseIdRef.current !== activeCaseId) return
    setInvestigationSelection(previous => {
      const current = previous?.caseId === activeCaseId ? previous : undefined
      return {
        caseId: activeCaseId,
        category: current?.category ?? 'laboratory',
        selected: { ...current?.selected, [category]: requestId },
        reportId: current?.category === category ? undefined : current?.reportId,
      }
    })
  }, [activeCaseId])
  const pageScope = JSON.stringify([session.user.id, session.actor.workspaceId, session.actor.epoch, session.actor.actorId, session.actor.practitionerRoleId, activeCaseId])
  const pageScopeRef = useRef(pageScope)
  pageScopeRef.current = pageScope
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const imagingView = useImagingViewState(activeCaseId ?? '')
  const selectedCase = visibleQueue.data?.items.find(item => item.caseId === activeCaseId)
  const detailKey = [
    'doctor-case',
    ...scope,
    activeCaseId,
    selectedCase?.diagnosticReportId,
  ] as const
  const detail = useQuery({
    enabled: activeCaseId !== undefined,
    queryFn: ({ signal }) => getDoctorCase(activeCaseId ?? '', signal),
    queryKey: detailKey,
    // 检验、放射与病理申请在后台执行：有申请尚未出结果时持续刷新，报告到达后页面自行更新。
    refetchInterval: query => selectedCase?.status === 'awaiting-report'
      || (
        query.state.data?.laboratoryRequests?.reportingSupported === true
        && query.state.data.laboratoryRequests.requests.some(isAwaitingResult)
      )
      || query.state.data?.examinationRequests?.requests.some(isAwaitingResult) === true
      || query.state.data?.imagingRequests?.requests.some(isAwaitingResult) === true
      || query.state.data?.pathologyRequests?.requests.some(isAwaitingResult) === true
      || query.state.data?.consultation?.replyAttempt?.status === 'executing'
      || query.state.data?.consultation?.replyAttempt?.status === 'blocked'
      ? 1_500
      : false,
  })
  const investigationView = useMemo<InvestigationView>(() => {
    const view = investigationSelection?.caseId === activeCaseId ? investigationSelection : undefined
    const groups = caseInvestigationRequests(detail.data)
    const selected: InvestigationView['selected'] = {}
    for (const category of ['laboratory', 'imaging', 'pathology', 'examination'] as const) {
      const requests = groups[category]
      const request = requests.find(item => item.id === view?.selected[category]) ?? requests[0]
      if (request !== undefined) selected[category] = request.id
    }
    return {
    caseId: activeCaseId ?? '',
    category: view?.category ?? 'laboratory',
    selected,
    reportId: view?.reportId,
  }
  }, [activeCaseId, detail.data, investigationSelection])
  const detailUnavailable = detail.isError && (detail.data === undefined
    || !(detail.error instanceof ApiClientError)
    || (detail.error.status !== 0 && detail.error.status < 500))
  const laboratoryPendingDrafts = useManualInvestigationDrafts(JSON.stringify([pageScope, activeCaseId, detail.data?.encounter.id, 'laboratory'])).rows
  const imagingPendingDrafts = useManualInvestigationDrafts(JSON.stringify([pageScope, activeCaseId, detail.data?.encounter.id, 'imaging']), 'imaging').rows
  const pathologyPendingDrafts = useManualInvestigationDrafts(JSON.stringify([pageScope, activeCaseId, detail.data?.encounter.id, 'pathology']), 'pathology').rows
  const completionBasisKey = useMemo(() => {
    const current = detail.data
    if (current === undefined) return ''
    return JSON.stringify([
      current.encounter.id,
      current.encounter.versionId,
      current.encounter.status,
      current.clinicalDocument?.draft?.version ?? 0,
      (current.clinicalDocument?.signed ?? []).map(doc => `${doc.documentId}:${doc.revisionNumber}`),
      current.diagnosis?.draftVersion ?? 0,
      current.diagnosis?.draft !== undefined,
      current.diagnosis?.confirmation?.id ?? '',
      current.diagnosis?.confirmation?.revisionNumber ?? 0,
      current.medicationConclusion?.draftVersion ?? 0,
      current.medicationConclusion?.draft !== undefined,
      current.medicationConclusion?.prescription?.id ?? '',
      current.medicationConclusion?.prescription?.status ?? '',
      current.medicationConclusion?.noMedication?.authoredAt ?? '',
      current.laboratoryRequests?.draftVersion ?? 0,
      current.laboratoryRequests?.draft !== undefined,
      (current.laboratoryRequests?.requests ?? []).map(r => `${r.id}:${r.status}:${r.report?.acknowledgement?.acknowledgedAt ?? ''}`),
      current.examinationRequests?.draftVersion ?? 0,
      current.examinationRequests?.draft !== undefined,
      (current.examinationRequests?.requests ?? []).map(r => `${r.id}:${r.status}:${r.report?.acknowledgement?.acknowledgedAt ?? ''}`),
      current.imagingRequests?.draftVersion ?? 0,
      current.imagingRequests?.draft !== undefined,
      (current.imagingRequests?.requests ?? []).map(r => `${r.id}:${r.status}:${r.report?.acknowledgement?.acknowledgedAt ?? ''}`),
      current.pathologyRequests?.draftVersion ?? 0,
      current.pathologyRequests?.draft !== undefined,
      (current.pathologyRequests?.requests ?? []).map(r => `${r.id}:${r.status}:${r.report?.acknowledgement?.acknowledgedAt ?? ''}`),
    ])
  }, [detail.data])
  const completion = useQuery<EncounterCompletionPreview>({
    enabled: detail.data?.consultation !== undefined
      && detail.data.encounter.status === 'in-progress'
      && detail.data.status !== 'awaiting-doctor',
    placeholderData: (previous: EncounterCompletionPreview | undefined) => (
      previous?.encounterId === detail.data?.encounter.id ? previous : undefined
    ),
    queryFn: ({ signal }) => getEncounterCompletion(detail.data?.encounter.id ?? '', signal),
    queryKey: [
      ...encounterCompletionScopeKey,
      detail.data?.encounter.id ?? '',
      detail.data?.encounter.versionId ?? '',
      completionBasisKey,
    ],
  })
  useEffect(() => {
    setLaboratoryItemId(undefined)
    setIndicationCode('')
    // 完诊纠错由详情页选择目标分区，不能被切例初始化覆盖。
    if (correctionNavigation?.caseId !== activeCaseId || correctionNavigation?.handled !== false) setActiveCaseSection('record')
  }, [activeCaseId, session.actor.epoch, session.actor.workspaceId])
  const catalog = useQuery({
    queryFn: ({ signal }) => getClinicalCatalog(signal),
    queryKey: ['clinical-catalog', ...scope],
  })
  const recommendationIdentity = JSON.stringify([pageScope, detail.data === undefined ? null : {
    encounter: detail.data.encounter, patient: detail.data.patient, presentation: detail.data.presentation,
    triage: detail.data.triage, allergies: detail.data.allergies, priorFacts: detail.data.priorFacts,
    turns: detail.data.consultation?.turns, clinicalDocument: detail.data.clinicalDocument,
    drafts: detail.data.drafts, diagnosis: detail.data.diagnosis, medicationConclusion: detail.data.medicationConclusion,
    report: detail.data.report, laboratoryRequests: detail.data.laboratoryRequests,
    examinationRequests: detail.data.examinationRequests,
    imagingRequests: detail.data.imagingRequests, pathologyRequests: detail.data.pathologyRequests,
  }, catalog.data])
  const recommendationInput = useRef({ identity: recommendationIdentity, revision: 0 })
  if (recommendationInput.current.identity !== recommendationIdentity) {
    recommendationInput.current = { identity: recommendationIdentity, revision: recommendationInput.current.revision + 1 }
  }
  const recommendationRevision = String(recommendationInput.current.revision)
  const referenceDiagnoses = useQuery({
    enabled: diagnosisReferenceSearch.enabled,
    queryFn: ({ signal }) => searchReferenceDiagnoses(
      diagnosisReferenceSearch.query,
      diagnosisReferenceSearch.page,
      signal,
    ),
    queryKey: [
      'reference-catalog',
      ...scope,
      'diagnoses',
      diagnosisReferenceSearch.query,
      diagnosisReferenceSearch.page,
    ],
  })
  const referenceLaboratory = useQuery({
    enabled: laboratoryReferenceSearch.enabled && activeCaseId !== undefined,
    queryFn: ({ signal }) => searchReferenceLaboratory(
      activeCaseId ?? '',
      laboratoryReferenceSearch.query,
      laboratoryReferenceSearch.page,
      signal,
    ),
    queryKey: [
      'reference-catalog',
      ...scope,
      'laboratory',
      activeCaseId,
      laboratoryReferenceSearch.query,
      laboratoryReferenceSearch.page,
    ],
  })
  const referenceMedications = useQuery({
    enabled: medicationReferenceSearch.enabled,
    queryFn: ({ signal }) => searchReferenceMedications(
      medicationReferenceSearch.query,
      medicationReferenceSearch.page,
      signal,
    ),
    queryKey: [
      'reference-catalog',
      ...scope,
      'medications',
      medicationReferenceSearch.query,
      medicationReferenceSearch.page,
    ],
  })
  const referenceCatalogSearches: ReferenceCatalogSearches = {
    diagnoses: {
      data: referenceDiagnoses.data,
      error: referenceDiagnoses.error,
      isError: referenceDiagnoses.isError,
      isFetching: referenceDiagnoses.isFetching,
      isPending: referenceDiagnoses.isPending,
      onSearch: (query, searchPage) => {
        if (diagnosisReferenceSearch.enabled && diagnosisReferenceSearch.query === query && diagnosisReferenceSearch.page === searchPage) {
          void referenceDiagnoses.refetch()
        } else {
          setDiagnosisReferenceSearch({ enabled: true, page: searchPage, query })
        }
      },
    },
    laboratory: {
      data: referenceLaboratory.data,
      error: referenceLaboratory.error,
      isError: referenceLaboratory.isError,
      isFetching: referenceLaboratory.isFetching,
      isPending: referenceLaboratory.isPending,
      onSearch: (query, searchPage) => {
        if (laboratoryReferenceSearch.enabled && laboratoryReferenceSearch.query === query && laboratoryReferenceSearch.page === searchPage) {
          void referenceLaboratory.refetch()
        } else {
          setLaboratoryReferenceSearch({ enabled: true, page: searchPage, query })
        }
      },
    },
    medications: {
      data: referenceMedications.data,
      error: referenceMedications.error,
      isError: referenceMedications.isError,
      isFetching: referenceMedications.isFetching,
      isPending: referenceMedications.isPending,
      onSearch: (query, searchPage) => {
        if (medicationReferenceSearch.enabled && medicationReferenceSearch.query === query && medicationReferenceSearch.page === searchPage) {
          void referenceMedications.refetch()
        } else {
          setMedicationReferenceSearch({ enabled: true, page: searchPage, query })
        }
      },
    },
  }
  const latestSignedDocForBaseline = detail.data?.clinicalDocument?.signed
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
  const latestSignedRevisionNumber = latestSignedDocForBaseline?.revisionNumber ?? 0
  const persistedClinicalDocumentVersion = `${detail.data?.clinicalDocument?.draft?.version ?? 0}:${latestSignedRevisionNumber}:${latestSignedDocForBaseline?.documentId ?? ''}`
  useEffect(() => {
    const currentDetail = detail.data
    if (currentDetail === undefined) return
    const next = createWorkingClinicalDocument(currentDetail)
    const previous = clinicalDocumentBaselines.current[currentDetail.caseId]
    const latestSigned = currentDetail.clinicalDocument?.signed
      .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
    const nextSignedRev = latestSigned?.revisionNumber ?? 0
    const signedRevisionAdvanced = previous !== undefined && nextSignedRev > previous.signedRevisionNumber
    clinicalDocumentBaselines.current[currentDetail.caseId] = {
      document: next,
      persisted: currentDetail.clinicalDocument?.draft ?? latestSigned?.content,
      recordedAdditionIds: new Set(currentDetail.consultationRecording?.additions.map(addition => addition.id)),
      signedRevisionNumber: nextSignedRev,
    }
    if (signedRevisionAdvanced && currentDetail.clinicalDocument?.draft === undefined) {
      useConsultationAmbientStore.getState().clearHumanEditedFields(currentDetail.caseId)
    }
    setWorkingClinicalDocuments(current => {
      const working = current[currentDetail.caseId]
      const merged = { ...next }
      // When a new signed revision arrives (e.g., via AI approval card or manual revision sign)
      // and there is no server draft, snap working document directly to the newly signed revision
      // instead of re-merging stale pre-sign local edits back in.
      if (!signedRevisionAdvanced && working !== undefined && previous !== undefined) {
        const humanEditedFields = new Set<string>(
          useConsultationAmbientStore.getState().humanEditedFieldsByCaseId[currentDetail.caseId] ?? [],
        )
        for (const field of Object.keys(next) as Array<keyof ClinicalDocumentContent>) {
          if (humanEditedFields.has(field)) {
            merged[field] = working[field] ?? ''
            continue
          }
          const newlyRecorded = currentDetail.consultationRecording?.additions.some(addition => addition.status === 'applied'
            && addition.ownership === 'automatic' && addition.field === field && !previous.recordedAdditionIds.has(addition.id))
          const firstAutomaticContent = currentDetail.consultationRecording?.hasSavedDraft === false
            && !previous.persisted?.[field]
            && currentDetail.consultationRecording.additions.some(addition => addition.status === 'applied' && addition.field === field)
          // 预填尚未持久化，首批自动内容来自空字段，应追加到已经改写的预填后。
          merged[field] = firstAutomaticContent && working[field] !== previous.document[field]
            ? [working[field], next[field]].filter(Boolean).join('\n')
            : mergeDocumentText(previous.document[field] ?? '', working[field] ?? '', next[field] ?? '', newlyRecorded ? '待核实补充：' : undefined)
        }
      }
      return {
        ...current,
        [currentDetail.caseId]: merged,
      }
    })
  }, [detail.data?.caseId, persistedClinicalDocumentVersion])
  const usesIndependentLaboratoryRequests = detail.data?.consultation !== undefined
  const laboratoryCatalog = catalog.data?.laboratory.filter(item => (
    usesIndependentLaboratoryRequests
      ? isLaboratoryRequestCatalogItemId(item.id)
      : item.id === 'lab-fever-panel'
  )) ?? []
  const draftLaboratoryItemId = detail.data?.laboratoryRequests?.draft?.catalogItemId
  const requestedLaboratoryItemId = laboratoryItemId ?? draftLaboratoryItemId
  const resolvedLaboratoryItemId = requestedLaboratoryItemId
    ?? (usesIndependentLaboratoryRequests ? '' : laboratoryCatalog[0]?.id)
    ?? ''
  const resolvedLaboratoryItem = laboratoryCatalog.find(item => item.id === resolvedLaboratoryItemId)
  const draftIndicationCode = detail.data?.laboratoryRequests?.draft?.catalogItemId === resolvedLaboratoryItemId
    ? detail.data.laboratoryRequests.draft.indicationCode
    : undefined
  const requestedIndicationCode = resolvedLaboratoryItem === undefined || resolvedLaboratoryItem.allowedIndicationCodes.includes(indicationCode)
    ? indicationCode || draftIndicationCode
    : draftIndicationCode
  const resolvedIndicationCode = resolvedLaboratoryItem === undefined
    ? requestedIndicationCode ?? (indicationCode || (resolvedLaboratoryItemId === '' ? '' : 'clinical-evaluation'))
    : resolvedLaboratoryItem.allowedIndicationCodes.includes(
      requestedIndicationCode ?? '',
    ) === true
      ? requestedIndicationCode ?? ''
      : resolvedLaboratoryItem?.allowedIndicationCodes[0] ?? ''
  const refreshCaseById = async (caseId: string | undefined, startedStatus?: DoctorQueueStatus) => {
    void invalidateDiseasePackSubjectQueries(queryClient, { caseId, kind: 'outpatient' })
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['doctor-queue', ...scope] }),
      queryClient.invalidateQueries({
        queryKey: caseId === undefined
          ? ['doctor-case', ...scope]
          : ['doctor-case', ...scope, caseId],
        refetchType: caseId === undefined ? 'active' : 'all',
      }),
      queryClient.invalidateQueries({ queryKey: encounterCompletionScopeKey }),
    ])
    // 队列拥有分组；移出待诊时，详情的报告 key 可能已经变化。
    const queuedStatus = queryClient.getQueryData<typeof queue.data>(queueKey)?.items.find(item => item.caseId === caseId)?.status
    const status = queryClient.getQueryState(queueKey)?.status === 'error' ? startedStatus : queuedStatus ?? startedStatus
    if (mountedRef.current && queueView === 'waiting' && caseId !== undefined && activeCaseIdRef.current === caseId && status !== undefined
      && doctorQueueViewStatusGroups.active.includes(status)) {
      onSelectedCaseIdChange(caseId)
      onQueueViewChange('active')
    }
  }
  const refreshCompletedCaseDetails = async () => {
    await queryClient.invalidateQueries({ queryKey: completedCaseDetailScopeKey })
  }
  const applySignCancellation = async (caseId: string, previewId: string) => {
    const queryKey = ['doctor-case', ...scope, caseId]
    await queryClient.cancelQueries({ queryKey })
    queryClient.setQueriesData<DoctorCaseDetail>({ queryKey }, current => {
      if (current?.consultationRecording?.signingPreparation?.previewId !== previewId) return current
      const { signingPreparation: _preparation, ...recording } = current.consultationRecording
      return {
    ...current,
    consultationRecording: recording,
  }
    })
  }
  const completeCaseEncounter = useMutation({
    mutationFn: ({ caseId, clinicalOverride }: { caseId: string; clinicalOverride?: ClinicalOverrideInput | undefined }) => {
      const current = detail.data
      const preview = completion.data
      if (
        current?.caseId !== caseId
        || preview?.encounterId !== current.encounter.id
        || preview.encounterVersion !== current.encounter.versionId
      ) {
        throw new Error(messages.encounterCompletionUnavailable)
      }
      return completeEncounter({
        clinicalOverride,
        encounterId: preview.encounterId,
        encounterVersion: preview.encounterVersion,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (response, variables) => {
      queryClient.setQueriesData<DoctorCaseDetail>({ queryKey: ['doctor-case', ...scope, variables.caseId] }, current => {
        if (current?.encounter.id !== response.data.encounterId) return current
        return { ...current, encounter: { ...current.encounter, status: response.data.status, versionId: response.data.encounterVersion } }
      })
      onSelectedCaseIdChange(variables.caseId)
      await Promise.all([
        refreshCaseById(variables.caseId),
        refreshCompletedCaseDetails(),
        queryClient.invalidateQueries({ queryKey: completedCaseListScopeKey }),
      ])
    },
  })
  const askQuestion = useMutation({
    onMutate: (): void => { retryPatientReply.reset() },
    mutationFn: ({ caseId, message }: { caseId: string; message: string }) => {
      const current = detail.data
      if (current?.caseId !== caseId || current.consultation === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      return sendConsultationMessage({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedConsultationVersion: current.consultation.version,
        message,
        taskId: current.taskId,
        taskVersion: current.taskVersion,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const retryPatientReply = useMutation({
    onMutate: (): void => { askQuestion.reset() },
    mutationFn: ({ caseId }: { caseId: string }) => {
      const current = detail.data
      if (current?.caseId !== caseId || current.consultation === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      return retryConsultationReply({
        encounterId: current.encounter.id,
        expectedConsultationVersion: current.consultation.version,
      }, newIdempotencyKey())
    },
    onSettled: async (_response, _error, variables) => refreshCaseById(variables.caseId),
  })
  const signingDependencies = (caseId: string) => {
    const current = detail.data
    const revisit = current?.drafts?.revisit
    const prescription = current?.drafts?.prescription
    const document = current?.drafts?.document
    if (
      current?.caseId !== caseId
      || revisit === undefined
      || prescription === undefined
      || document === undefined
    ) {
      throw new Error(messages.consultationUnavailable)
    }
    const expectedVersions: Record<string, string> = {
      [`Condition/${revisit.conditionId}`]: revisit.conditionVersion,
      [`Encounter/${current.encounter.id}`]: current.encounter.versionId,
      [`Task/${current.taskId}`]: current.taskVersion,
    }
    for (const item of prescription.items) {
      expectedVersions[`MedicationRequest/${item.medicationRequestId}`] = item.versionId
    }
    return {
      draftVersions: {
        documentDraft: document.version,
        prescription: prescription.version,
        revisitDraft: revisit.version,
      },
      encounterId: current.encounter.id,
      expectedVersions,
    }
  }
  const start = useMutation({
    onMutate: ({ caseId }) => { onSelectedCaseIdChange(caseId) },
    mutationFn: ({ caseId }: { caseId: string }) => {
      if (detail.data?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return startFirstVisit({
        encounterId: detail.data.encounter.id,
        encounterVersion: detail.data.encounter.versionId,
        taskId: detail.data.taskId,
        taskVersion: detail.data.taskVersion,
      }, newIdempotencyKey())
    },
    onSuccess: async (response, variables) => refreshCaseById(variables.caseId, response.data.status),
  })
  const beginRevisit = useMutation({
    onMutate: ({ caseId }) => { onSelectedCaseIdChange(caseId) },
    mutationFn: ({ caseId }: { caseId: string }) => {
      if (detail.data?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return startRevisit({
        encounterId: detail.data.encounter.id,
        encounterVersion: detail.data.encounter.versionId,
        taskId: detail.data.taskId,
        taskVersion: detail.data.taskVersion,
      }, newIdempotencyKey())
    },
    onSuccess: async (response, variables) => refreshCaseById(variables.caseId, response.data.status),
  })
  const saveDraft = useMutation({
    mutationFn: ({ caseId, ...input }: {
      assessment: string
      caseId: string
      historyOfPresentIllness: string
    }) => {
      if (detail.data?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return saveFirstVisitDraft({
        ...input,
        encounterId: detail.data.encounter.id,
        encounterVersion: detail.data.encounter.versionId,
        expectedDraftVersion: detail.data.drafts?.firstVisit?.version ?? 0,
      }, newIdempotencyKey())
    },
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const issueOrder = useMutation({
    mutationFn: ({ caseId }: { caseId: string }) => {
      if (detail.data?.caseId !== caseId || catalog.data === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      const catalogItemId = resolvedLaboratoryItemId
      const catalogItem = laboratoryCatalog.find(item => item.id === catalogItemId)
      const expectedDraftVersion = detail.data.drafts?.firstVisit?.version
      const resolvedLegacyIndicationCode = resolvedIndicationCode || catalogItem?.allowedIndicationCodes[0]
      if (
        catalogItemId.length === 0
        || expectedDraftVersion === undefined
        || resolvedLegacyIndicationCode === undefined
      ) {
        throw new Error(messages.consultationUnavailable)
      }
      return issueLaboratoryOrder({
        catalogItemId,
        encounterId: detail.data.encounter.id,
        encounterVersion: detail.data.encounter.versionId,
        expectedDraftVersion,
        indicationCode: resolvedLegacyIndicationCode,
        taskId: detail.data.taskId,
        taskVersion: detail.data.taskVersion,
      }, newIdempotencyKey())
    },
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const saveLaboratoryRequest = useMutation({
    mutationFn: ({ caseId, override }: { caseId: string; override?: { catalogItemId: string; indicationCode: string } }) => {
      const current = detail.data
      const catalogItemId = override?.catalogItemId ?? resolvedLaboratoryItemId
      const indicationCode = override?.indicationCode ?? resolvedIndicationCode
      if (current?.caseId !== caseId
        || !isLaboratoryRequestCatalogItemId(catalogItemId)
        || indicationCode.length === 0) {
        throw new Error(messages.consultationUnavailable)
      }
      return saveLaboratoryRequestDraft({
        catalogItemId,
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: current.laboratoryRequests?.draftVersion ?? 0,
        indicationCode,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const issueRequest = useMutation({
    mutationFn: ({ caseId, clinicalOverride }: { caseId: string; clinicalOverride?: ClinicalOverrideInput | undefined }) => {
      const current = detail.data
      const requestState = current?.laboratoryRequests
      if (current?.caseId !== caseId || requestState?.draft === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      return issueLaboratoryRequest({
        clinicalOverride,
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: requestState.draftVersion,
      }, newIdempotencyKey())
    },
    onSuccess: async (response, variables) => {
      if (activeCaseIdRef.current === variables.caseId) {
        saveLaboratoryRequest.reset()
        setLaboratoryItemId('')
        setIndicationCode('')
        selectInvestigationRequest('laboratory', response.data.request.id)
      }
      await refreshCaseById(variables.caseId)
    },
  })
  const deleteRequestDraft = useMutation({
    mutationFn: (caseId: string) => {
      const current = detail.data
      const requestState = current?.laboratoryRequests
      if (current?.caseId !== caseId || requestState?.draft === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      return deleteLaboratoryRequestDraft({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: requestState.draftVersion,
      }, newIdempotencyKey())
    },
    onError: async (_error, caseId) => refreshCaseById(caseId),
    onSuccess: async (_response, caseId) => {
      if (activeCaseIdRef.current === caseId) {
        saveLaboratoryRequest.reset()
        setLaboratoryItemId('')
        setIndicationCode('')
      }
      await refreshCaseById(caseId)
    },
  })
  const cancelRequest = useMutation({
    mutationFn: ({ request }: { caseId: string; request: LaboratoryRequest }) => (
      cancelLaboratoryRequest({
        requestId: request.id,
        requestVersion: request.version,
        serviceRequestId: request.serviceRequestId,
        serviceRequestVersion: request.serviceRequestVersion,
        taskId: request.taskId,
        taskVersion: request.taskVersion,
      }, newIdempotencyKey())
    ),
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const acknowledgeReport = useMutation({
    mutationFn: ({ request }: { caseId: string; request: LaboratoryRequest }) => {
      if (request.report === undefined) throw new Error(messages.consultationUnavailable)
      return acknowledgeLaboratoryReport({
        diagnosticReportId: request.report.diagnosticReportId,
        diagnosticReportVersion: request.report.diagnosticReportVersion,
        requestId: request.id,
        requestVersion: request.version,
      }, newIdempotencyKey())
    },
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const correctReport = useMutation({
    mutationFn: ({ input, request }: {
      caseId: string
      input: LaboratoryReportCorrectionInput
      request: LaboratoryRequest
    }) => {
      if (request.report === undefined) throw new Error(messages.consultationUnavailable)
      return correctLaboratoryReport({
        ...input,
        diagnosticReportId: request.report.diagnosticReportId,
        diagnosticReportVersion: request.report.diagnosticReportVersion,
        requestId: request.id,
        requestVersion: request.version,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => {
      await Promise.all([
        refreshCaseById(variables.caseId),
        refreshCompletedCaseDetails(),
      ])
    },
    onSuccess: async (_response, variables) => {
      await Promise.all([
        refreshCaseById(variables.caseId),
        refreshCompletedCaseDetails(),
      ])
    },
  })
  const confirmVisitKind = useMutation({
    mutationFn: ({ caseId, visitKind, reason }: { caseId: string; visitKind: 'initial' | 'follow-up'; reason: string }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return confirmClinicalVisitKind({ encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId, visitKind, reason }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => {
      prepareClinicalDocumentSign.reset()
      await refreshCaseById(variables.caseId)
    },
  })
  const saveDocumentDraft = useMutation({
    mutationFn: ({ caseId, document }: { caseId: string; document: ClinicalDocumentContent }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return saveClinicalDocumentDraft({
        document, encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: current.clinicalDocument?.draft?.version ?? 0,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => {
      if ((detail.data?.clinicalDocument?.signed.length ?? 0) > 0) {
        signStructuredDocument.reset()
        reviseClinicalDocument.reset()
      }
      await refreshCaseById(variables.caseId)
    },
  })
  const prepareClinicalDocumentSign = useMutation({
    mutationFn: async ({ caseId, document }: {
      caseId: string
      document: ClinicalDocumentContent
    }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      const saved = await saveClinicalDocumentDraft({
        document,
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: current.clinicalDocument?.draft?.version ?? 0,
      }, newIdempotencyKey())
      return previewStructuredClinicalDocumentSign({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: saved.data.draftVersion,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => {
      if ((detail.data?.clinicalDocument?.signed.length ?? 0) > 0) {
        signStructuredDocument.reset()
        reviseClinicalDocument.reset()
      }
      await refreshCaseById(variables.caseId)
    },
  })
  const cancelClinicalDocumentSign = useMutation({
    mutationFn: ({ caseId, previewId }: { caseId: string; previewId: string }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return cancelStructuredClinicalDocumentSign({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId, previewId
      },
        `cancel-sign:${session.actor.practitionerRoleId}:${previewId}:${current.encounter.versionId}`)
    },
    onSuccess: async (response, variables) => {
      await applySignCancellation(variables.caseId, response.data.previewId)
      if (prepareClinicalDocumentSign.data?.data.previewId === response.data.previewId) prepareClinicalDocumentSign.reset()
      await refreshCaseById(variables.caseId)
    },
    onError: async (_error, variables): Promise<void> => {
      const queryKey = ['doctor-case', ...scope, variables.caseId]
      try {
        await queryClient.refetchQueries({ queryKey }, { throwOnError: true })
      } catch { return }
      const current = queryClient.getQueriesData<DoctorCaseDetail>({ queryKey })
        .find(([key, value]) => value?.caseId === variables.caseId && queryClient.getQueryState(key)?.status === 'success')?.[1]
      if (current?.consultationRecording === undefined
        || current.consultationRecording.signingPreparation?.previewId === variables.previewId) return
      if (prepareClinicalDocumentSign.variables?.caseId === variables.caseId
        && prepareClinicalDocumentSign.data?.data.previewId === variables.previewId) prepareClinicalDocumentSign.reset()
      cancelClinicalDocumentSign.reset()
    },
  })
  const signStructuredDocument = useMutation({
    mutationFn: ({ caseId, preview }: {
      caseId: string
      preview: ClinicalDocumentSignPreview
    }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return signStructuredClinicalDocument({
        commitToken: preview.commitToken,
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        previewId: preview.previewId,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => {
      useConsultationAmbientStore.getState().clearHumanEditedFields(variables.caseId)
      setWorkingClinicalDocuments(({ [variables.caseId]: _cleared, ...rest }) => rest)
      prepareClinicalDocumentSign.reset()
      reviseClinicalDocument.reset()
      await refreshCaseById(variables.caseId)
    },
  })
  const reviseClinicalDocument = useMutation({
    mutationFn: (input: ClinicalDocumentRevisionInput) => reviseStructuredClinicalDocument({
      compositionId: input.compositionId,
      compositionVersion: input.compositionVersion,
      document: input.document,
      encounterId: input.encounterId,
      encounterVersion: input.encounterVersion,
      reason: input.reason,
    }, newIdempotencyKey()),
    onError: async (_error, variables) => {
      await Promise.all([
        refreshCaseById(variables.caseId),
        refreshCompletedCaseDetails(),
      ])
    },
    onSuccess: async (_response, variables) => {
      useConsultationAmbientStore.getState().clearHumanEditedFields(variables.caseId)
      setWorkingClinicalDocuments(({ [variables.caseId]: _cleared, ...rest }) => rest)
      signStructuredDocument.reset()
      await Promise.all([
        refreshCaseById(variables.caseId),
        refreshCompletedCaseDetails(),
      ])
    },
  })
  const savePrescription = useMutation({
    mutationFn: ({ caseId, items }: {
      caseId: string
      items: Parameters<typeof savePrescriptionDraft>[0]['items']
    }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return savePrescriptionDraft({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: current.medicationConclusion?.draftVersion ?? 0,
        items,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => {
      removePrescriptionDraft.reset()
      await refreshCaseById(variables.caseId)
    },
  })
  const removePrescriptionDraft = useMutation({
    mutationFn: ({ caseId }: { caseId: string }) => {
      const current = detail.data
      const state = current?.medicationConclusion
      if (current?.caseId !== caseId) {
        throw new Error(messages.consultationUnavailable)
      }
      if (state?.draft === undefined) {
        return Promise.resolve({
          auditId: '',
          data: { draftVersion: state?.draftVersion ?? 0 },
          effects: [],
          requestId: '',
          warnings: [],
        })
      }
      return deletePrescriptionDraft({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: state.draftVersion,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => {
      savePrescription.reset()
      await refreshCaseById(variables.caseId)
    },
  })
  useEffect(() => {
    removePrescriptionDraft.reset()
  }, [activeCaseId])
  // Clear stale draft-save/delete errors whenever a formal prescription or no-medication conclusion becomes active
  // (e.g., issued externally via AI approval card or prepared recommendations confirmation).
  const activePrescriptionKey = detail.data?.caseId === undefined
    ? undefined
    : `${detail.data.caseId}:${detail.data.medicationConclusion?.prescription?.status === 'withdrawn' ? '' : (detail.data.medicationConclusion?.prescription?.id ?? '')}:${detail.data.medicationConclusion?.noMedication?.authoredAt ?? ''}`
  const prevActivePrescriptionKeyRef = useRef<string | undefined>(activePrescriptionKey)
  useEffect(() => {
    const prev = prevActivePrescriptionKeyRef.current
    prevActivePrescriptionKeyRef.current = activePrescriptionKey
    if (activePrescriptionKey === undefined || activePrescriptionKey === prev) return
    const hasActiveRx = detail.data?.medicationConclusion?.prescription !== undefined
      && detail.data.medicationConclusion.prescription.status !== 'withdrawn'
    const hasNoMed = detail.data?.medicationConclusion?.noMedication !== undefined
    if (hasActiveRx || hasNoMed) {
      savePrescription.reset()
      removePrescriptionDraft.reset()
    }
  }, [activePrescriptionKey, detail.data?.medicationConclusion?.noMedication, detail.data?.medicationConclusion?.prescription])
  const issueCasePrescription = useMutation({
    mutationFn: ({ caseId, clinicalOverride }: { caseId: string; clinicalOverride?: ClinicalOverrideInput | undefined }) => {
      const current = detail.data
      const state = current?.medicationConclusion
      if (current?.caseId !== caseId || state?.draft === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      return issuePrescription({
        clinicalOverride,
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: state.draftVersion,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => {
      savePrescription.reset()
      await refreshCaseById(variables.caseId)
    },
  })
  const confirmCaseNoMedication = useMutation({
    mutationFn: ({ caseId }: { caseId: string }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return confirmNoMedication({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: current.medicationConclusion?.draftVersion ?? 0,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const withdrawCaseNoMedication = useMutation({
    mutationFn: ({ caseId, conclusionId }: { caseId: string; conclusionId: string }) => {
      const current = detail.data
      const noMedication = current?.medicationConclusion?.noMedication
      if (current?.caseId !== caseId || noMedication?.id !== conclusionId) {
        throw new Error(messages.consultationUnavailable)
      }
      return withdrawNoMedication({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedConclusionVersion: noMedication.version,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const withdrawCasePrescription = useMutation({
    mutationFn: ({ caseId, prescriptionId }: { caseId: string; prescriptionId: string }) => {
      const current = detail.data
      const prescription = current?.medicationConclusion?.prescription
      if (current?.caseId !== caseId || prescription?.id !== prescriptionId) {
        throw new Error(messages.consultationUnavailable)
      }
      return withdrawPrescription({
        expectedPrescriptionVersion: prescription.version,
        medicationRequests: prescription.items.map(item => ({
          id: item.medicationRequestId,
          version: item.medicationRequestVersion,
        })),
        prescriptionId: prescription.id,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => {
      await Promise.all([
        refreshCaseById(variables.caseId),
        refreshCompletedCaseDetails(),
      ])
    },
    onSuccess: async (_response, variables) => {
      await Promise.all([
        refreshCaseById(variables.caseId),
        refreshCompletedCaseDetails(),
      ])
    },
  })
  const saveCaseDiagnosis = useMutation({
    mutationFn: ({ caseId, entries }: {
      caseId: string
      entries: DiagnosisDraftEntry[]
    }) => {
      const current = detail.data
      if (current?.caseId !== caseId) throw new Error(messages.consultationUnavailable)
      return saveDiagnosisDraft({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        entries,
        expectedDraftVersion: current.diagnosis?.draftVersion ?? 0,
      }, newIdempotencyKey())
    },
    onError: async (_error, variables) => refreshCaseById(variables.caseId),
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const confirmCaseDiagnosis = useMutation({
    mutationFn: ({ caseId }: { caseId: string }) => {
      const current = detail.data
      if (current?.caseId !== caseId || current.diagnosis?.draft === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      return confirmDiagnosis({
        encounterId: current.encounter.id,
        encounterVersion: current.encounter.versionId,
        expectedDraftVersion: current.diagnosis.draftVersion,
      }, newIdempotencyKey())
    },
    onSuccess: async (_response, variables) => {
      saveCaseDiagnosis.reset()
      await refreshCaseById(variables.caseId)
    },
  })
  // Reset stale diagnosis draft/confirm errors when diagnosis confirmation advances externally (e.g., AI approval card).
  const diagnosisConfirmationKey = detail.data?.caseId === undefined || detail.data.diagnosis?.confirmation === undefined
    ? undefined
    : `${detail.data.caseId}:${detail.data.diagnosis.confirmation.id}:${detail.data.diagnosis.confirmation.revisionNumber}`
  const prevDiagnosisConfirmationKeyRef = useRef<string | undefined>(diagnosisConfirmationKey)
  useEffect(() => {
    const prev = prevDiagnosisConfirmationKeyRef.current
    prevDiagnosisConfirmationKeyRef.current = diagnosisConfirmationKey
    if (diagnosisConfirmationKey !== undefined && diagnosisConfirmationKey !== prev && detail.data?.diagnosis?.draft === undefined) {
      saveCaseDiagnosis.reset()
      confirmCaseDiagnosis.reset()
    }
  }, [detail.data?.diagnosis?.draft, diagnosisConfirmationKey])
  const saveRevisit = useMutation({
    mutationFn: (input: {
      caseId: string
      diagnosis: { code: string; display: string }
      document: { assessment: string; plan: string }
      medications: Array<{
        catalogItemId: string
        doseText: string
        frequencyCode: string
        quantity: number
        routeCode: MedicationRoute
      }>
    }) => {
      if (detail.data?.caseId !== input.caseId) throw new Error(messages.consultationUnavailable)
      const revisit = detail.data.drafts?.revisit
      const prescription = detail.data.drafts?.prescription
      const expectedVersions: Record<string, string> = {
        [`Encounter/${detail.data.encounter.id}`]: detail.data.encounter.versionId,
      }
      if (revisit !== undefined) {
        expectedVersions[`Condition/${revisit.conditionId}`] = revisit.conditionVersion
      }
      for (const item of prescription?.items ?? []) {
        expectedVersions[`MedicationRequest/${item.medicationRequestId}`] = item.versionId
      }
      return saveRevisitDraft({
        diagnosis: input.diagnosis,
        document: input.document,
        draftVersions: {
          documentDraft: detail.data.drafts?.document?.version ?? 0,
          prescription: prescription?.version ?? 0,
          revisitDraft: revisit?.version ?? 0,
        },
        encounterId: detail.data.encounter.id,
        expectedVersions,
        medications: input.medications,
      }, newIdempotencyKey())
    },
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const previewSign = useMutation({
    mutationFn: ({ caseId }: { caseId: string }) => (
      previewClinicalSign(signingDependencies(caseId), newIdempotencyKey())
    ),
  })
  const completeSign = useMutation({
    mutationFn: ({ caseId }: { caseId: string }) => {
      if (previewSign.variables?.caseId !== caseId || previewSign.data === undefined) {
        throw new Error(messages.consultationUnavailable)
      }
      const dependencies = signingDependencies(caseId)
      return signClinicalDocument({
        commitToken: previewSign.data.data.commitToken,
        encounterId: dependencies.encounterId,
        expectedVersions: dependencies.expectedVersions,
        previewId: previewSign.data.data.previewId,
      }, newIdempotencyKey())
    },
    onSuccess: async (_response, variables) => refreshCaseById(variables.caseId),
  })
  const persistedWorkingClinicalDocument = useMemo(
    () => (detail.data === undefined ? undefined : createWorkingClinicalDocument(detail.data)),
    [detail.data],
  )
  const currentClinicalDocument = detail.data === undefined
    ? undefined
    : workingClinicalDocuments[detail.data.caseId] ?? persistedWorkingClinicalDocument
  const hasUnsavedClinicalDocumentChanges = persistedWorkingClinicalDocument !== undefined && currentClinicalDocument !== undefined
    && (Object.keys(persistedWorkingClinicalDocument) as Array<keyof ClinicalDocumentContent>)
      .some(field => (currentClinicalDocument[field] ?? '') !== (persistedWorkingClinicalDocument[field] ?? ''))
  const latestSignedClinicalDocumentId = detail.data?.clinicalDocument?.signed
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]?.documentId
  const clinicalDocumentUpdates = useClinicalDocumentUpdates(
    detail.data?.caseId,
    currentClinicalDocument,
    detail.data?.encounter.status === 'in-progress',
    latestSignedClinicalDocumentId,
  )
  const canCorrectReports = session.availableRoles.some(role => role.code === 'administrator')
  const runImagingAction = async <Result,>(caseId: string, action: () => Promise<Result>): Promise<Result> => {
    const result = await action()
    await refreshCaseById(caseId)
    return result
  }
  return {
    navigation,
    queueView,
    onQueueViewChange,
    correctionNavigation,
    locale,
    onCorrectionNavigationHandled,
    onSelectedCaseIdChange,
    session,
    messages,
    scope,
    page,
    setPage,
    activeCaseSection,
    setActiveCaseSection,
    completionNavigate,
    setCompletionNavigateStable,
    caseDetailRoot,
    queue,
    visibleQueue,
    setLaboratoryItemId,
    setIndicationCode,
    workingClinicalDocuments,
    setWorkingClinicalDocuments,
    agentDraftHydrationRevisions,
    hydrateAgentDraft,
    activeCaseId,
    activeCaseIdRef,
    selectInvestigation,
    selectInvestigationRequest,
    pageScope,
    laboratoryPendingDrafts,
    imagingPendingDrafts,
    pathologyPendingDrafts,
    pageScopeRef,
    mountedRef,
    imagingView,
    detail,
    investigationView,
    detailUnavailable,
    completion,
    catalog,
    recommendationRevision,
    referenceCatalogSearches,
    usesIndependentLaboratoryRequests,
    laboratoryCatalog,
    resolvedLaboratoryItemId,
    resolvedLaboratoryItem,
    resolvedIndicationCode,
    refreshCaseById,
    applySignCancellation,
    completeCaseEncounter,
    askQuestion,
    retryPatientReply,
    signingDependencies,
    start,
    beginRevisit,
    saveDraft,
    issueOrder,
    saveLaboratoryRequest,
    issueRequest,
    deleteRequestDraft,
    cancelRequest,
    acknowledgeReport,
    correctReport,
    confirmVisitKind,
    saveDocumentDraft,
    prepareClinicalDocumentSign,
    cancelClinicalDocumentSign,
    signStructuredDocument,
    reviseClinicalDocument,
    savePrescription,
    removePrescriptionDraft,
    issueCasePrescription,
    confirmCaseNoMedication,
    withdrawCaseNoMedication,
    withdrawCasePrescription,
    saveCaseDiagnosis,
    confirmCaseDiagnosis,
    saveRevisit,
    previewSign,
    completeSign,
    currentClinicalDocument,
    hasUnsavedClinicalDocumentChanges,
    clinicalDocumentUpdates,
    canCorrectReports,
    runImagingAction,
  }
}

export type DoctorCaseModel = ReturnType<typeof useDoctorCaseModel>
