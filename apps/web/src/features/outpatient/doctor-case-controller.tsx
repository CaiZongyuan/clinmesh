import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import { useAdviceCitations } from './advice-citation.ts'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@clinmesh/ui/components/dialog'
import { PrevisitEntry } from './previsit-entry.tsx'
import { loadGoldenCaseEntry } from '../simulation/index.ts'
import { useSignItemName } from './use-sign-item-name.ts'
import type { PersonalReturn } from '@clinmesh/contracts/clinical-proposal'
import { PersonalItems } from './personal-items.tsx'
import { ClosureActions } from './closure-actions.tsx'
import { CarePlanActions } from './care-plan-actions.tsx'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { subscribeDoctorEvents } from './workspace-events.ts'
import { Badge } from '@clinmesh/ui/components/badge'
import { consultationModeResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { apiMutation, getDoctorQueue, getDoctorCompletedCases } from '../../shell/api-client.ts'
import {
  doctorQueueViewSchema,
  type DoctorQueueView
} from '@clinmesh/contracts/his'
import {
  isDemoProfileCapabilityDisabled,
  isDemoProfileNoiseReductionEnabled,
} from '@clinmesh/contracts/runtime-assembly'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { CheckCircleIcon, CheckIcon, ClipboardCheckIcon, ClipboardPenIcon, StethoscopeIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { z } from 'zod'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import { registerBeforeReload } from '../../shell/web-version-sync.ts'
import { InpatientReferral } from '../inpatient/index.ts'
import { WorkspaceActionBar, WorkspaceHeaderPatient } from '../../shell/workspace-card-layout.tsx'
import {
  getWorkspaceErrorMessage,
  getWorkspaceErrorTitle,
} from '../../shell/workspace-error.ts'
import { formatFen, stableViewKey } from '../../shell/workspace-format.ts'
import { outpatientCaseFlowState } from '../../shell/workspace-flow.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { formatClinicalDateTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { createWorkingClinicalDocument } from './clinical-document-content.ts'
import { buildClinicalSignPaperMeta, buildOutpatientPaperMeta, useResolvedPaperDiagnoses } from './clinical-document-paper.tsx'
import { hasOpenPrescriptionChangesetDraft } from './mild-observation-closure-model.ts'
import { CaseDetail } from './doctor-case-detail.tsx'
import { useDoctorCaseModel } from './doctor-case-model.tsx'
import { caseInvestigationRequests, type CompletedCaseCorrectionNavigation, type DoctorCaseControllerProps, type DoctorWorkspaceProps, type EncounterCompletionAction, ErrorAlert, emptyDoctorAgentDraftHydrationRevisions, type GoldenLaunchTarget } from './doctor-case-support.tsx'
import { useExternalDocuments } from './use-external-documents.ts'
import { DoctorDraftMarksProvider } from './doctor-draft-fields.tsx'
import { DoctorPreparationProvider } from './doctor-preparation-state.tsx'
import { DoctorQueueModule, PrevisitProgressBadge } from './doctor-queue-module.tsx'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { insertImagingReportSummary } from './imaging-report-summary.ts'
import { DoctorCaseDetailRegion, DoctorWorkspaceLayout } from './responsive-layout.tsx'
import { useActiveEncounterStore } from '../../shell/active-encounter-context.tsx'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import {
  ClinicalSignBar,
  CLINICAL_DOCUMENT_TO_NOTE_FIELD,
  findOpenDraftGroup,
  listSignableDraftGroups,
  clinicalProposalQueryKeys,
  scrollAndFlashProposalElement,
  useClinicalChangeset,
} from '../clinical-proposal/index.ts'
import { OutpatientChangesetProvider } from './outpatient-changeset-context.tsx'

const GoldenCaseEntry = lazyWorkspace(loadGoldenCaseEntry)
const loadCompletedCases = () => import('./doctor-completed-cases.tsx').then(mod => ({ default: mod.DoctorCompletedCaseLibrary }))
const DoctorCompletedCaseLibrary = lazyWorkspace(loadCompletedCases, props => props.navigation)
const loadCompletionActionBar = () => import('./doctor-completion-action.tsx').then(mod => ({ default: mod.DoctorCompletionActionBar }))
const DoctorCompletionActionBar = lazyWorkspace(loadCompletionActionBar, 'overlay')

function hasUnsafeLaunchCaseIdChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x2f || code === 0x5c) {
      return true
    }
  }
  return false
}

function readLaunchCaseIdFromUrl(currentPractitionerRoleId: string | undefined): string | undefined {
  if (typeof window === 'undefined') return undefined
  const params = new URLSearchParams(window.location.search)
  const requestedRoleId = params.get('practitionerRoleId')?.trim()
  if (requestedRoleId !== undefined && requestedRoleId.length > 0 && requestedRoleId !== currentPractitionerRoleId) {
    return undefined
  }
  const rawCaseId = params.get('caseId')?.trim()
  if (rawCaseId === undefined || rawCaseId.length === 0 || rawCaseId.length > 128) return undefined
  if (hasUnsafeLaunchCaseIdChar(rawCaseId)) return undefined
  return rawCaseId
}

function clearConsumedLaunchCaseParams(): void {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  if (!params.has('caseId') && !params.has('encounterId') && !params.has('patientId')) return
  params.delete('caseId')
  params.delete('encounterId')
  params.delete('patientId')
  const nextQuery = params.toString()
  const nextUrl = `${window.location.pathname}${nextQuery.length > 0 ? `?${nextQuery}` : ''}${window.location.hash}`
  window.history.replaceState(window.history.state, '', nextUrl)
}

const DOCTOR_RELOAD_SELECTION_KEY = 'clinmesh.doctor-case-reload:v1'
const doctorReloadSelectionSchema = z.strictObject({
  caseId: z.string().min(1).max(128).optional(),
  queueTab: z.enum([...doctorQueueViewSchema.options, 'completed']),
  scope: z.string().min(1).max(512),
})

function readDoctorReloadSelection(scopeKey: string): { caseId?: string | undefined; queueTab: DoctorQueueView | 'completed' } | undefined {
  try {
    const raw = sessionStorage.getItem(DOCTOR_RELOAD_SELECTION_KEY)
    if (raw === null) return undefined
    const parsed = doctorReloadSelectionSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || parsed.data.scope !== scopeKey) return undefined
    return {
      ...(parsed.data.caseId === undefined ? {} : { caseId: parsed.data.caseId }),
      queueTab: parsed.data.queueTab,
    }
  } catch {
    return undefined
  }
}

function clearDoctorReloadSelection(): void {
  try {
    sessionStorage.removeItem(DOCTOR_RELOAD_SELECTION_KEY)
  } catch {
    // Storage failures must not interrupt workstation entry.
  }
}

registerSignOutCleanup(clearDoctorReloadSelection)

function saveDoctorReloadSelection(
  scopeKey: string,
  selection: { caseId?: string | undefined; queueTab: DoctorQueueView | 'completed' },
): void {
  const parsed = doctorReloadSelectionSchema.safeParse({
    ...(selection.caseId === undefined ? {} : { caseId: selection.caseId }),
    queueTab: selection.queueTab,
    scope: scopeKey,
  })
  if (!parsed.success) return
  try {
    sessionStorage.setItem(DOCTOR_RELOAD_SELECTION_KEY, JSON.stringify(parsed.data))
  } catch {
    // Storage failures must not block reloading into a new build.
  }
}

export function DoctorWorkspace(props: DoctorWorkspaceProps): React.JSX.Element {
  const actor = props.session.actor
  const outpatient = useModuleEnabled('outpatient', props.session)
  const longitudinal = useModuleEnabled('longitudinal-care', props.session)
  const carePlanDisabled = isDemoProfileCapabilityDisabled(props.session.demoProfile, 'care-plan')
  const demoPresetNoiseReduction = props.demoPresetNoiseReduction
    ?? isDemoProfileNoiseReductionEnabled(props.session.demoProfile)
  if (!outpatient && longitudinal) return <section className="p-4">
    {carePlanDisabled ? null : <CarePlanActions session={props.session} locale={props.locale} />}
    <h2>{props.locale === 'zh-CN' ? '检查结果闭环' : 'Diagnostic follow-up'}</h2>
    <PersonalItems session={props.session} locale={props.locale} queueTab="reports" selectedCaseId={undefined} onOpen={() => {}} />
  </section>
  const launchCaseId = readLaunchCaseIdFromUrl(actor.practitionerRoleId)
  return (
    <DoctorWorkspaceScope
      key={JSON.stringify([actor.workspaceId, actor.epoch, actor.actorId, actor.practitionerRoleId])}
      launchCaseId={launchCaseId}
      {...props}
      demoPresetNoiseReduction={demoPresetNoiseReduction}
    />
  )
}

function DoctorWorkspaceScope({
  demoPresetNoiseReduction = false,
  launchCaseId,
  locale,
  session,
}: DoctorWorkspaceProps & { readonly launchCaseId?: string | undefined }): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  // The business panes unmount independently; the shared tabs keep one indicator and DOM host.
  // Scoped slots/parking own host cleanup; React 18 replays effects without reattaching refs.
  const [navigationHost] = useState(() => document.createElement('div'))
  const navigationParking = useRef<HTMLDivElement>(null)
  const mountNavigation = useCallback((element: HTMLDivElement | null) => {
    const target = element ?? navigationParking.current
    if (target === null) return
    // Park before the old pane is removed, then move into the new slot without resetting CSS or focus.
    if (target.isConnected && navigationHost.isConnected && 'moveBefore' in target && typeof target.moveBefore === 'function') target.moveBefore(navigationHost, null)
    else target.append(navigationHost)
  }, [navigationHost])
  const [choosing, setChoosing] = useState(false)
  const [compactGoldenDialog, setCompactGoldenDialog] = useState(false)
  const [goldenDialogPending, setGoldenDialogPending] = useState(false)
  const { workspaceId, epoch, actorId, practitionerRoleId } = session.actor
  const scope = useMemo(() => [workspaceId, epoch, actorId, practitionerRoleId] as const,
    [workspaceId, epoch, actorId, practitionerRoleId])
  const reloadScopeKey = useMemo(
    () => JSON.stringify([session.user.id, workspaceId, epoch, actorId, practitionerRoleId]),
    [session.user.id, workspaceId, epoch, actorId, practitionerRoleId],
  )
  const [restoredSelection] = useState(() => (
    launchCaseId === undefined ? readDoctorReloadSelection(reloadScopeKey) : undefined
  ))
  const [activeTab, setActiveTab] = useState<DoctorQueueView | 'completed'>(() => restoredSelection?.queueTab ?? 'active')
  const [completedInitialCaseId, setCompletedInitialCaseId] = useState<string | undefined>(() => (
    restoredSelection?.queueTab === 'completed' ? restoredSelection.caseId : undefined
  ))
  const [returnTarget, setReturnTarget] = useState<PersonalReturn['target']>()
  const [goldenLaunchTarget, setGoldenLaunchTarget] = useState<GoldenLaunchTarget>()
  const handleGoldenLaunchTargetHandled = useCallback(() => setGoldenLaunchTarget(undefined), [])
  const [selectedCaseId, setSelectedCaseId] = useState<string | undefined>(() => launchCaseId ?? restoredSelection?.caseId)
  const lastAppliedLaunchCaseIdRef = useRef<string | undefined>(launchCaseId)
  const [pendingQueueCaseId, setPendingQueueCaseId] = useState<string | undefined>(() => (
    launchCaseId ?? (restoredSelection?.queueTab === 'completed' ? undefined : restoredSelection?.caseId)
  ))
  const userSelectedTabRef = useRef(restoredSelection !== undefined)
  const autoSwitchedEmptyActiveRef = useRef(false)
  const [correctionNavigation, setCorrectionNavigation] = useState<
    CompletedCaseCorrectionNavigation
  >()
  const queryClient = useQueryClient()
  const activeCaseId = useRef<string | undefined>(undefined)
  const setActiveCaseId = useCallback((caseId: string | undefined) => { activeCaseId.current = caseId }, [])
  const latestSelectionRef = useRef<{ caseId?: string | undefined; queueTab: DoctorQueueView | 'completed' }>({
    caseId: selectedCaseId,
    queueTab: activeTab,
  })
  latestSelectionRef.current = {
    caseId: selectedCaseId ?? activeCaseId.current,
    queueTab: activeTab,
  }
  useEffect(() => {
    clearDoctorReloadSelection()
  }, [])
  useEffect(() => registerBeforeReload(() => {
    saveDoctorReloadSelection(reloadScopeKey, {
      caseId: latestSelectionRef.current.caseId ?? activeCaseId.current,
      queueTab: latestSelectionRef.current.queueTab,
    })
  }), [reloadScopeKey])
  useEffect(() => subscribeDoctorEvents(queryClient, session.user.id, session.actor, () => activeCaseId.current),
    [queryClient, session.user.id, session.actor])
  const activeQueue = useQuery({ queryKey: ['doctor-queue', ...scope, 'active', 1], queryFn: ({ signal }) => getDoctorQueue(signal, 1, 'active') })
  const waitingKey = ['doctor-queue', ...scope, 'waiting', 1] as const
  const waitingQueue = useQuery({ queryKey: waitingKey, queryFn: ({ signal }) => getDoctorQueue(signal, 1, 'waiting') })
  const completedQueue = useQuery({ queryKey: ['doctor-completed-cases', ...scope, {}, 1], queryFn: ({ signal }) => getDoctorCompletedCases({}, signal) })
  useEffect(() => {
    if (launchCaseId !== undefined && launchCaseId !== lastAppliedLaunchCaseIdRef.current) {
      lastAppliedLaunchCaseIdRef.current = launchCaseId
      setPendingQueueCaseId(launchCaseId)
      setSelectedCaseId(launchCaseId)
      setActiveTab('active')
    }
  }, [launchCaseId])
  // 工作区事件可在挂号刷新途中再次使队列失效。等目标实际出现在队列后再完成一次性定位。
  useEffect(() => {
    if (!pendingQueueCaseId || selectedCaseId !== pendingQueueCaseId) return
    if (activeQueue.data?.items.some(item => item.caseId === pendingQueueCaseId)) {
      setActiveTab('active')
    } else if (waitingQueue.data?.items.some(item => item.caseId === pendingQueueCaseId)) {
      setActiveTab('waiting')
    } else {
      return
    }
    setPendingQueueCaseId(undefined)
  }, [activeQueue.data, pendingQueueCaseId, selectedCaseId, waitingQueue.data])
  useEffect(() => {
    if (
      launchCaseId !== undefined
      || selectedCaseId !== undefined
      || activeTab !== 'active'
      || userSelectedTabRef.current
      || autoSwitchedEmptyActiveRef.current
      || activeQueue.data === undefined
      || waitingQueue.data === undefined
    ) {
      return
    }
    if (activeQueue.data.items.length === 0 && waitingQueue.data.items.length > 0) {
      autoSwitchedEmptyActiveRef.current = true
      setActiveTab('waiting')
    }
  }, [activeQueue.data, activeTab, launchCaseId, selectedCaseId, waitingQueue.data])
  const handleSelectedCaseIdChange = useCallback((nextCaseId: string | undefined) => {
    setPendingQueueCaseId(undefined)
    setReturnTarget(undefined)
    setGoldenLaunchTarget(current => (current?.caseId === nextCaseId ? current : undefined))
    if (nextCaseId !== lastAppliedLaunchCaseIdRef.current) {
      clearConsumedLaunchCaseParams()
    }
    setSelectedCaseId(nextCaseId)
  }, [])
  const queueTabClassName = cn(
    'min-w-0 gap-1 px-1 dark:data-selected:bg-background dark:data-selected:text-foreground dark:data-selected:shadow-xs',
    locale === 'en-US' && 'h-auto flex-col whitespace-normal',
  )
  const queueLabelClassName = locale === 'en-US' ? 'min-w-0 max-w-full wrap-anywhere whitespace-normal' : undefined
  const simulation = useModuleEnabled('case-simulation', session)
  const now = useClinicalNow()
  const navigation = (
    <>
    {now && <time className="mb-2 block text-center text-xs font-medium tabular-nums text-muted-foreground" dateTime={now}>
      {locale === 'zh-CN' ? '当前 ' : 'Now '}{formatShanghaiMinute(now)}
    </time>}
    <TabsList data-view-switch="" aria-label={messages.consultation} className="grid h-auto! w-full grid-cols-3">
      <TabsTrigger aria-describedby={(activeQueue.data?.total ?? 0) > 0 ? 'doctor-queue-count-active' : undefined} aria-label={messages.doctorActiveQueue} className={queueTabClassName} value="active"><span className={queueLabelClassName}>{messages.doctorActiveQueue}</span>{(activeQueue.data?.total ?? 0) > 0 ? <Badge aria-label={messages.doctorQueueCount.replace('{count}', String(activeQueue.data?.total ?? '—'))} id="doctor-queue-count-active" className="px-1 tabular-nums" variant="secondary">{activeQueue.data?.total ?? '—'}</Badge> : null}</TabsTrigger>
      <TabsTrigger aria-describedby={(waitingQueue.data?.total ?? 0) > 0 ? 'doctor-queue-count-waiting' : undefined} aria-label={messages.doctorWaitingQueue} className={queueTabClassName} value="waiting"><span className={queueLabelClassName}>{messages.doctorWaitingQueue}</span>{(waitingQueue.data?.total ?? 0) > 0 ? <Badge aria-label={messages.doctorQueueCount.replace('{count}', String(waitingQueue.data?.total ?? '—'))} id="doctor-queue-count-waiting" className="px-1 tabular-nums" variant="secondary">{waitingQueue.data?.total ?? '—'}</Badge> : null}</TabsTrigger>
      <TabsTrigger aria-describedby={(completedQueue.data?.total ?? 0) > 0 ? 'doctor-queue-count-completed' : undefined} aria-label={messages.doctorCompletedQueue} className={queueTabClassName} value="completed"><span className={queueLabelClassName}>{messages.doctorCompletedQueue}</span>{(completedQueue.data?.total ?? 0) > 0 ? <Badge aria-label={messages.doctorQueueCount.replace('{count}', String(completedQueue.data?.total ?? '—'))} id="doctor-queue-count-completed" className="px-1 tabular-nums" variant="secondary">{completedQueue.data?.total ?? '—'}</Badge> : null}</TabsTrigger>
    </TabsList>
    {simulation && session.worldMode === 'sandbox' && session.actor.roleCode === 'outpatient-doctor' && (
      <Dialog
        open={choosing}
        pending={compactGoldenDialog && goldenDialogPending}
        onOpenChange={(nextOpen) => {
          setChoosing(nextOpen)
          if (!nextOpen) {
            setCompactGoldenDialog(false)
            setGoldenDialogPending(false)
          }
        }}
      >
        <DialogTrigger render={<Button type="button" size="sm" variant="outline" className="mt-1 w-full" />}>
          {locale === 'zh-CN' ? '选择黄金案例' : 'Choose a golden case'}
        </DialogTrigger>
        <DialogContent
          data-agent-hidden=""
          className={compactGoldenDialog ? 'max-w-[460px] p-0' : 'max-h-[90dvh] overflow-y-auto sm:max-w-4xl'}
        >
          {compactGoldenDialog ? null : (
            <DialogHeader><DialogTitle>{locale === 'zh-CN' ? '沙盒演练' : 'Sandbox exercise'}</DialogTitle></DialogHeader>
          )}
          <GoldenCaseEntry
            inDialog
            session={session}
            locale={locale}
            onCompactChange={setCompactGoldenDialog}
            onPendingChange={setGoldenDialogPending}
            onCloseDialog={() => {
              setChoosing(false)
              setCompactGoldenDialog(false)
              setGoldenDialogPending(false)
            }}
            renderPrevisit={registrationId =>
              session.actor.practitionerRoleId && <PrevisitEntry key={registrationId} registrationId={registrationId}
                role={session.actor.practitionerRoleId} zh={locale === 'zh-CN'} />}
            onContinue={(caseId, options) => {
              setChoosing(false)
              setCompactGoldenDialog(false)
              setGoldenDialogPending(false)
              if (options?.initialSection) {
                setGoldenLaunchTarget({
                  caseId,
                  section: options.initialSection,
                  investigationCategory: options.investigationCategory,
                })
              } else {
                setGoldenLaunchTarget(undefined)
              }
              handleSelectedCaseIdChange(caseId)
              setPendingQueueCaseId(caseId)
              setActiveTab('active')
            }}
          />
        </DialogContent>
      </Dialog>
    )}
    <PersonalItems session={session} locale={locale} queueTab={activeTab} selectedCaseId={selectedCaseId} onOpen={target => {
      void queryClient.invalidateQueries({ queryKey: clinicalProposalQueryKeys.changeset('outpatient', target.subjectId) })
      handleSelectedCaseIdChange(target.subjectId)
      setCorrectionNavigation(undefined)
      setActiveTab('active')
      setReturnTarget(target)
    }} />
    </>
  )
  const navigationSlot = <div className="min-w-0" ref={mountNavigation} />
  return (
    <Tabs className="min-h-0 flex-1 gap-0" onValueChange={value => {
      if (value !== 'active' && value !== 'waiting' && value !== 'completed') return
      userSelectedTabRef.current = true
      clearConsumedLaunchCaseParams()
      setActiveTab(value)
      setCompletedInitialCaseId(undefined)
      setReturnTarget(undefined)
      setPendingQueueCaseId(undefined)
      setSelectedCaseId(undefined)
      setCorrectionNavigation(undefined)
    }} value={activeTab === 'testing' || activeTab === 'reports-ready' ? 'active' : activeTab}>
      <div aria-hidden="true" className="pointer-events-none fixed -left-10000 top-0" ref={navigationParking} />
      {createPortal(navigation, navigationHost)}
      {activeTab !== 'completed' ? (
        <DoctorCaseController
          returnTarget={returnTarget}
          onLocated={() => setReturnTarget(undefined)}
          onActiveCaseChange={setActiveCaseId}
          navigation={navigationSlot}
          queueView={activeTab}
          onQueueViewChange={setActiveTab}
          correctionNavigation={correctionNavigation}
          goldenLaunchTarget={goldenLaunchTarget}
          onGoldenLaunchTargetHandled={handleGoldenLaunchTargetHandled}
          demoPresetNoiseReduction={demoPresetNoiseReduction}
          key={`${session.actor.workspaceId}:${session.actor.epoch}`}
          locale={locale}
          onCorrectionNavigationHandled={() => setCorrectionNavigation(current => (
            current === undefined ? undefined : { ...current, handled: true }
          ))}
          onSelectedCaseIdChange={handleSelectedCaseIdChange}
          selectedCaseId={selectedCaseId}
          session={session}
        />
      ) : (
        <DoctorCompletedCaseLibrary
          initialSelectedCaseId={completedInitialCaseId}
          onActiveCaseChange={setActiveCaseId}
          navigation={navigationSlot}
          locale={locale}
          onOpenCorrection={(caseId, target) => {
            setCompletedInitialCaseId(undefined)
            setSelectedCaseId(caseId)
            setCorrectionNavigation({ caseId, handled: false, target })
            setActiveTab('active')
          }}
          session={session}
        />
      )}
    </Tabs>
  )
}

function DoctorCaseController({ demoPresetNoiseReduction = false, onActiveCaseChange, returnTarget, onLocated, ...props }: DoctorCaseControllerProps & {
  returnTarget: PersonalReturn['target'] | undefined
  onLocated: () => void
  onActiveCaseChange: (caseId: string | undefined) => void
}): React.JSX.Element {
  const model = useDoctorCaseModel(props)
  const queryClient = useQueryClient()
  useEffect(() => onActiveCaseChange(model.activeCaseId), [model.activeCaseId, onActiveCaseChange])
  const {
    navigation,
    queueView,
    correctionNavigation,
    locale,
    onCorrectionNavigationHandled,
    onSelectedCaseIdChange,
    session,
    messages,
    setPage,
    setActiveCaseSection,
    completionNavigate,
    setCompletionNavigateStable,
    caseDetailRoot,
    visibleQueue,
    setLaboratoryItemId,
    setIndicationCode,
    workingClinicalDocuments,
    setWorkingClinicalDocuments,
    agentDraftHydrationRevisions,
    activeCaseId,
    selectInvestigation,
    selectInvestigationRequest,
    pageScope,
    imagingView,
    detail,
    investigationView,
    detailUnavailable,
    completion,
    catalog,
    recommendationRevision,
    referenceCatalogSearches,
    laboratoryCatalog,
    resolvedLaboratoryItemId,
    resolvedIndicationCode,
    refreshCaseById,
    completeCaseEncounter,
    askQuestion,
    retryPatientReply,
    start,
    beginRevisit,
    saveDraft,
    issueOrder,
    saveLaboratoryRequest,
    issueRequest,
    deleteRequestDraft,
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
    hasUnsavedClinicalDocumentChanges,
    clinicalDocumentUpdates,
    canCorrectReports,
  } = model
  const clinicalProposalEnabled = useModuleEnabled('clinical-proposal', session)
  const [reading, setReading] = useState<{ caseId: string; reportId: string }>()
  const openReport = (reportId: string) => {
    if (activeCaseId) setReading({ caseId: activeCaseId, reportId })
  }
  const [completionReview, setCompletionReview] = useState<{ caseId: string; signature: string }>()
  const syncSignatureAfterModalNoMedRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    syncSignatureAfterModalNoMedRef.current = undefined
    setCompletionReview(undefined)
  }, [pageScope])
  const [consultationPillHost, setConsultationPillHost] = useState<HTMLDivElement | null>(null)
  const floatingConsultationExpanded = useFloatingConsultationStore(state => state.expanded)
  const setActiveEncounter = useActiveEncounterStore(state => state.setActiveEncounter)
  const clearActiveEncounter = useActiveEncounterStore(state => state.clearActiveEncounter)
  useEffect(() => {
    const active = detail.data
    if (active === undefined) {
      clearActiveEncounter()
      return
    }
    setActiveEncounter({
      encounterId: active.encounter.id,
      caseId: active.caseId,
      patientId: active.patient.id,
      patientName: active.patient.name,
    })
  }, [clearActiveEncounter, detail.data, setActiveEncounter])
  useEffect(() => () => clearActiveEncounter(), [clearActiveEncounter])
  const adviceCitations = useAdviceCitations(activeCaseId ?? '', pageScope, recommendationRevision, locale === 'zh-CN')
  const external = useExternalDocuments(activeCaseId ?? '', pageScope, false)
  const completionAligned = detail.data !== undefined
    && completion.data !== undefined
    && completion.data.encounterId === detail.data.encounter.id
    && completion.data.encounterVersion === detail.data.encounter.versionId
  const completionSignature = stableViewKey({
    preview: completion.data, diagnosis: detail.data?.diagnosis?.confirmation,
    signed: detail.data?.clinicalDocument?.signed, medication: detail.data?.medicationConclusion,
    documents: external.data,
  })
  useEffect(() => {
    if (
      syncSignatureAfterModalNoMedRef.current === undefined
      || syncSignatureAfterModalNoMedRef.current !== activeCaseId
      || completionReview?.caseId !== activeCaseId
      || confirmCaseNoMedication.isPending
      || completion.isFetching
    ) {
      return
    }
    if (confirmCaseNoMedication.isError) {
      syncSignatureAfterModalNoMedRef.current = undefined
      return
    }
    const medicationConclusionComplete = completion.data?.items.some(
      item => item.code === 'medication-conclusion-recorded' && item.status === 'complete',
    ) === true
    if (
      detail.data?.medicationConclusion?.noMedication !== undefined
      && medicationConclusionComplete
      && completionAligned
    ) {
      syncSignatureAfterModalNoMedRef.current = undefined
      setCompletionReview({ caseId: activeCaseId, signature: completionSignature })
    }
  }, [
    activeCaseId,
    completion.data?.items,
    completion.isFetching,
    completionAligned,
    completionReview?.caseId,
    completionSignature,
    confirmCaseNoMedication.isError,
    confirmCaseNoMedication.isPending,
    detail.data?.medicationConclusion?.noMedication,
  ])
  // The completion trigger remounts when the review bar closes; focus it once it is back.
  const restoreCompletionTrigger = useRef(false)
  const closeCompletion = () => {
    syncSignatureAfterModalNoMedRef.current = undefined
    restoreCompletionTrigger.current = true
    setCompletionReview(undefined)
  }
  const handoffReadonly = detail.data?.careTeamAccess?.handoffReadonly === true
  const canClaim = detail.data?.careTeamAccess?.canClaim === true
  const canWrite = !handoffReadonly && detail.data?.careTeamAccess?.canWrite !== false
  const consulting = !detailUnavailable && canWrite && detail.data !== undefined && detail.data.consultation !== undefined
    && detail.data.encounter.status === 'in-progress' && detail.data.status !== 'awaiting-doctor'
  const showPrevisitHandoff = !detailUnavailable && detail.data !== undefined
    && detail.data.status !== 'awaiting-doctor' && detail.data.status !== 'awaiting-triage'
  const priorDocument = detail.data?.clinicalDocument?.signed.toSorted((a, b) => b.revisionNumber - a.revisionNumber).at(0)
  const priorNote = priorDocument && {
    payload: Object.fromEntries(Object.entries(priorDocument.content).map(([field, value]) =>
      [CLINICAL_DOCUMENT_TO_NOTE_FIELD[field as keyof typeof CLINICAL_DOCUMENT_TO_NOTE_FIELD], value])),
    fieldOrigins: priorDocument.originSnapshot?.fieldOrigins,
  }
  const previewNoteRef = useRef<() => void>(null)
  const changesetController = useClinicalChangeset({
    subjectKind: 'outpatient',
    subjectId: activeCaseId,
    patientId: detail.data?.patient.id,
    enabled: consulting && clinicalProposalEnabled,
    onClinicalDataCommitted: async () => {
      void queryClient.invalidateQueries({ queryKey: ['personal-items', session.actor.workspaceId, session.actor.epoch, session.actor.actorId, session.actor.practitionerRoleId] })
      if (activeCaseId !== undefined) {
        await refreshCaseById(activeCaseId)
      }
    },
  })
  const getItemName = useSignItemName(changesetController.changeset, changesetController.previewResult, catalog.data, locale === 'zh-CN', catalog.isError)
  const hospitalMedicationIds = useMemo(
    () => (catalog.data ? new Set(catalog.data.medications.map(medication => medication.id)) : undefined),
    [catalog.data],
  )
  useEffect(() => {
    if (!returnTarget || activeCaseId !== returnTarget.subjectId) return
    setActiveCaseSection(returnTarget.section)
    if (returnTarget.investigationKind) selectInvestigation(returnTarget.investigationKind)
  }, [activeCaseId, returnTarget, selectInvestigation, setActiveCaseSection])
  const goldenLaunchTarget = props.goldenLaunchTarget
  const onGoldenLaunchTargetHandled = props.onGoldenLaunchTargetHandled
  useEffect(() => {
    if (!goldenLaunchTarget || activeCaseId !== goldenLaunchTarget.caseId) return
    setActiveCaseSection(goldenLaunchTarget.section)
    if (detail.data?.caseId !== goldenLaunchTarget.caseId) return
    if (goldenLaunchTarget.investigationCategory) {
      const requests = caseInvestigationRequests(detail.data)[goldenLaunchTarget.investigationCategory]
      const preferred = requests.find(item => item.status === 'reported')
        ?? requests.find(item => item.report !== undefined)
        ?? requests[0]
      selectInvestigation(goldenLaunchTarget.investigationCategory, preferred?.id)
    }
    onGoldenLaunchTargetHandled?.()
  }, [activeCaseId, detail.data, goldenLaunchTarget, onGoldenLaunchTargetHandled, selectInvestigation, setActiveCaseSection])
  useEffect(() => {
    if (!returnTarget || activeCaseId !== returnTarget.subjectId || !consulting
      || changesetController.changeset?.changesetId !== returnTarget.changesetId) return
    const root = caseDetailRoot.current
    if (!root) return
    const tryLocate = () => {
      const element = Array.from(root.querySelectorAll<HTMLElement>('[data-returned-group-id]')).find(node =>
        node.dataset.returnedGroupId === returnTarget.groupId && node.dataset.returnedSeq === String(returnTarget.downstreamStatusSeq)
        && !node.closest('details, [hidden]'))
      if (element && scrollAndFlashProposalElement(element)) {
        element.focus({ preventScroll: true })
        onLocated()
        return true
      }
      return false
    }
    if (tryLocate()) return
    const observer = new MutationObserver(() => {
      if (tryLocate()) observer.disconnect()
    })
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
    return () => observer.disconnect()
  }, [activeCaseId, changesetController.changeset?.changesetId, consulting, onLocated, returnTarget])
  const completionAction: EncounterCompletionAction = {
    error: completeCaseEncounter.variables?.caseId === activeCaseId ? completeCaseEncounter.error : null,
    onSubmit: clinicalOverride => {
      if (activeCaseId === undefined) return
      completeCaseEncounter.mutate({ caseId: activeCaseId, clinicalOverride })
    },
    pending: completeCaseEncounter.isPending && completeCaseEncounter.variables?.caseId === activeCaseId,
    success: completeCaseEncounter.isSuccess && completeCaseEncounter.variables?.caseId === activeCaseId,
  }
  const completionBasisSyncing = changesetController.signMutation.isPending
    || changesetController.recoverMutation.isPending
    || changesetController.acknowledgeDirectiveMutation.isPending
    || confirmCaseDiagnosis.isPending
    || signStructuredDocument.isPending
    || reviseClinicalDocument.isPending
    || issueCasePrescription.isPending
    || confirmCaseNoMedication.isPending
    || withdrawCaseNoMedication.isPending
    || withdrawCasePrescription.isPending
    || completion.isPending
    || completion.isFetching
    || !completionAligned
  const completionBar = (
    <WorkspaceActionBar
      center={floatingConsultationExpanded ? undefined : <div className="min-w-0" ref={setConsultationPillHost} />}
      action={
        <Button data-completion-trigger="" type="button"
          ref={element => { if (element && restoreCompletionTrigger.current) { restoreCompletionTrigger.current = false; element.focus() } }}
          disabled={completionBasisSyncing || completion.isError}
          title={completion.isError ? messages.encounterCompletionUnavailable : undefined}
          onClick={() => { if (activeCaseId !== undefined) setCompletionReview({ caseId: activeCaseId, signature: completionSignature }) }}>
          <ClipboardCheckIcon aria-hidden="true" data-icon="inline-start" />
          {locale === 'zh-CN' ? '完诊核对' : 'Review visit'} {completion.data === undefined ? '' : `${completion.data.items.filter(item => item.status === 'complete').length}/${completion.data.items.length}`}
        </Button>
      }
    />
  )
  const dockConsultationPill = consulting && !completionAction.success
  const outpatientPaperMeta = detail.data === undefined
    ? undefined
    : buildOutpatientPaperMeta({ detail: detail.data, locale, session })
  const openDiagnosisGroup = findOpenDraftGroup(changesetController.changeset, 'diagnosis-set')
  const signPaperDiagnoses = useResolvedPaperDiagnoses(detail.data, catalog.data?.diagnoses, locale, openDiagnosisGroup)
  const signPaperMeta = detail.data === undefined
    ? undefined
    : buildClinicalSignPaperMeta({
        detail: detail.data,
        diagnoses: signPaperDiagnoses,
        locale,
        messages,
        paperMeta: outpatientPaperMeta,
      })
  return (
    <OutpatientChangesetProvider value={{
      adviceCitations,
      onPreviewSign: () => previewNoteRef.current?.(),
      previewSignDisabled: Boolean(completionReview) || changesetController.previewSignMutation.isPending
        || changesetController.signMutation.isPending
        || !listSignableDraftGroups(changesetController.changeset).some(group => group.groupKind === 'clinical-note'),
      controller: changesetController,
      previewResult: changesetController.previewResult,
      clinicalProposalEnabled,
      currentActorId: session.actor.actorId,
    }}><DoctorDraftMarksProvider><DoctorPreparationProvider session={session} detail={detailUnavailable ? undefined : detail.data} scope={pageScope}
      inputRevision={recommendationRevision}
      formRevisions={activeCaseId === undefined ? undefined : agentDraftHydrationRevisions[activeCaseId]}
      enabled={!detailUnavailable && canWrite && detail.data?.consultation !== undefined && detail.data.encounter.status === 'in-progress' && detail.data.status !== 'awaiting-doctor'}>
      {detailUnavailable || detail.data === undefined ? null : <WorkspaceHeaderPatient>{detail.data.patient.name}</WorkspaceHeaderPatient>}
      <DoctorWorkspaceLayout locale={locale} flowState={detailUnavailable || detail.data === undefined ? {}
        : outpatientCaseFlowState(detail.data.encounter.status === 'completed' ? 'completed' : detail.data.status)}
        action={completionAction.success ? <section aria-label={locale === 'zh-CN' ? '完诊操作' : 'Encounter completion action'}>
          <WorkspaceActionBar tone="complete" summary={<span role="status">{messages.encounterCompleted} · {locale === 'zh-CN' ? '已交给收费处缴费' : 'Handed to the cashier for payment'}</span>}
            reason={locale === 'zh-CN' ? '完诊列表可查' : 'Available in Completed visits'} />
        </section> : completionReview !== undefined && completionReview.caseId === activeCaseId && completion.data !== undefined ? <>{completionBar}<DoctorCompletionActionBar
          detail={detail.data} documents={external.data?.documents}
          action={completionAction} basisCurrent={!completion.isFetching && !completion.isError && completionAligned && completionReview.signature === completionSignature}
          confirmNoMedicationAction={
            completion.data.canConfirmNoMedication === true
            && !hasOpenPrescriptionChangesetDraft(changesetController.changeset)
              ? {
                  error: confirmCaseNoMedication.variables?.caseId === activeCaseId ? confirmCaseNoMedication.error : null,
                  onSubmit: () => {
                    if (activeCaseId === undefined) return
                    syncSignatureAfterModalNoMedRef.current = activeCaseId
                    confirmCaseNoMedication.mutate({ caseId: activeCaseId })
                  },
                  pending: confirmCaseNoMedication.isPending && confirmCaseNoMedication.variables?.caseId === activeCaseId,
                }
              : undefined
          }
          locale={locale} messages={messages} onBack={closeCompletion}
          onRead={reportId => { setCompletionReview(undefined); openReport(reportId) }}
          onNavigate={target => { completionNavigate?.(target); setCompletionReview(undefined) }} preview={completion.data} /></>
        : consulting && clinicalProposalEnabled ? (
          <ClinicalSignBar
            key={changesetController.approvalScope}
            fallback={completionBar}
            previewNoteRef={previewNoteRef}
            priorNote={priorNote}
            outpatientPrerequisites={detail.data === undefined ? undefined : {
              clinicalNoteSigned: (detail.data.clinicalDocument?.signed.length ?? 0) > 0,
              primaryDiagnosisConfirmed: detail.data.diagnosis?.confirmation?.entries.some(entry => entry.role === 'primary') === true,
            }}
            getItemName={getItemName}
            hospitalMedicationIds={hospitalMedicationIds}
            approvalPending={
              changesetController.approveActionProposalsMutation.isPending
              || changesetController.rejectActionProposalMutation.isPending
            }
            center={floatingConsultationExpanded ? undefined : <div className="min-w-0" ref={setConsultationPillHost} />}
            changeset={changesetController.changeset}
            locale={locale}
            onApproveActionProposals={proposalIds => changesetController.approveActionProposalsMutation.mutateAsync(proposalIds)}
            onFocusRecovery={() => {
              const recoveryEl = caseDetailRoot.current?.querySelector<HTMLElement>('[data-changeset-recovery-panel]')
              scrollAndFlashProposalElement(recoveryEl ?? null)
            }}
            onNavigateToSection={section => setActiveCaseSection(section)}
            onPreviewSign={selectedGroupIds => changesetController.previewSignMutation.mutateAsync({
              selectedGroupIds: [...selectedGroupIds],
            })}
            onRejectActionProposal={proposalId => changesetController.rejectActionProposalMutation.mutateAsync(proposalId)}
            onSign={input => changesetController.signMutation.mutateAsync({
              expectedRev: input.expectedRev,
              selectedGroupIds: [...input.selectedGroupIds],
              previewDigest: input.previewDigest,
              ...(input.confirmReportReview ? { confirmReportReview: true } : {}),
              expectedVersions: input.expectedVersions,
              ...(input.groupOverrides === undefined ? {} : { groupOverrides: [...input.groupOverrides] }),
            })}
            paperMeta={signPaperMeta}
            pendingActionProposals={changesetController.pendingActionProposals}
            previewPending={changesetController.previewSignMutation.isPending}
            signPending={changesetController.signMutation.isPending}
          />
        ) : consulting ? completionBar
        : !detailUnavailable && !handoffReadonly && detail.data !== undefined && detail.data.encounter.status === 'in-progress' && detail.data.status === 'awaiting-doctor' && (canClaim || canWrite) ? (
          <WorkspaceActionBar
            summary={messages.status_awaitingDoctor}
            reason={model.previsitProgress?.handedOff === false ? <span className="font-medium text-warning">
              {locale === 'zh-CN' ? '接诊时自动交出 · 患者未核对' : 'Auto-handoff on start · Unreviewed by patient'}
            </span> : null}
            action={<Button agentResponsibility disabled={start.isPending && start.variables?.caseId === detail.data.caseId} onClick={() => start.mutate({ caseId: detail.data.caseId })} type="button">
              <StethoscopeIcon data-icon="inline-start" />
              {messages.startFirstVisit}
            </Button>}
          />
        ) : !detailUnavailable && canWrite && detail.data !== undefined && detail.data.encounter.status === 'in-progress' && detail.data.status === 'awaiting-revisit' ? (
          <WorkspaceActionBar
            summary={messages.status_awaitingRevisit}
            reason={locale === 'zh-CN' ? '轮到你：查看复诊结果，点击开始复诊' : 'Next: review revisit results and start the revisit'}
            action={<Button agentResponsibility disabled={beginRevisit.isPending && beginRevisit.variables?.caseId === detail.data.caseId} onClick={() => beginRevisit.mutate({ caseId: detail.data.caseId })} type="button">
              <StethoscopeIcon data-icon="inline-start" />
              {messages.startRevisit}
            </Button>}
          />
        ) : undefined}
        selectedCaseId={activeCaseId} queueLabel={messages.waitingPatients} detailLabel={messages.caseDetail}
        queue={showDetail => (
          <DoctorQueueModule
            navigation={navigation}
            queueView={queueView}
            onFilter={props.onQueueViewChange}
            activeCaseId={activeCaseId}
            messages={messages}
            onQueuePageChange={(nextPage) => {
              setPage(nextPage)
              if (queueView !== 'testing' && queueView !== 'reports-ready') onSelectedCaseIdChange(undefined)
            }}
            onSelectCase={caseId => { model.selectQueueCase(caseId); showDetail() }}
            queueData={visibleQueue.data}
            queueError={visibleQueue.error}
            queuePending={visibleQueue.isPending}
            onRetry={() => { void visibleQueue.refetch() }}
          />
        )}>
        <DoctorCaseDetailRegion containerRef={caseDetailRoot} labelledBy="case-detail-heading">
          <h2 className="sr-only" id="case-detail-heading">{messages.caseDetail}</h2>
          {consulting && !clinicalProposalEnabled ? (
            <Alert data-testid="clinical-proposal-disabled-notice">
              <AlertTitle>{locale === 'zh-CN' ? '待签批变更模块未启用' : 'Clinical proposal module disabled'}</AlertTitle>
              <AlertDescription>
                {locale === 'zh-CN'
                  ? '当前运行配置未启用「待签批变更（clinical-proposal）」模块，门诊单轨编辑与签批处于只读保护状态，请在设置中心启用并重启后继续接诊。'
                  : 'The clinical-proposal module is not enabled in this runtime profile. Outpatient single-track editing and signing are read-only until enabled.'}
              </AlertDescription>
            </Alert>
          ) : null}
          {catalog.error === null ? null : <Alert variant="destructive">
            <AlertTitle>{locale === 'zh-CN' ? '诊疗目录读取失败' : 'Clinical catalog could not be loaded'}</AlertTitle>
            <AlertDescription><Button onClick={() => { void catalog.refetch() }} size="sm" type="button" variant="outline">{messages.suggestionRetry}</Button></AlertDescription>
          </Alert>}
          {!detail.isError || detailUnavailable ? null : <Alert>
            <AlertTitle>{locale === 'zh-CN' ? '病例刷新失败' : 'Case refresh failed'}</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center gap-2">
              <span>{locale === 'zh-CN' ? '已保留当前病例信息。' : 'Current case information is retained.'}</span>
              <Button disabled={detail.isFetching} onClick={() => { void detail.refetch() }} size="sm" type="button" variant="outline">{messages.suggestionRetry}</Button>
            </AlertDescription>
          </Alert>}
          {issueOrder.isSuccess && issueOrder.variables.caseId === activeCaseId ? (
            <Alert className="shrink-0">
              <CheckIcon aria-hidden="true" />
              <AlertTitle>{messages.laboratoryOrderIssued}</AlertTitle>
              <AlertDescription>
                {messages.awaitingLaboratoryPayment} · {formatFen(issueOrder.data.data.totalFen, locale)}
              </AlertDescription>
            </Alert>
          ) : null}
          {completeSign.isSuccess && completeSign.variables.caseId === activeCaseId ? (
            <Alert className="shrink-0">
              <CheckCircleIcon aria-hidden="true" />
              <AlertTitle>{messages.encounterCompleted}</AlertTitle>
              <AlertDescription>{messages.awaitingMedicationPayment}</AlertDescription>
            </Alert>
          ) : null}
          {detail.isPending && activeCaseId !== undefined ? <Skeleton className="h-64 w-full" /> : detailUnavailable && detail.error !== null ? (
            <><ErrorAlert message={getWorkspaceErrorMessage(detail.error, messages)} title={getWorkspaceErrorTitle(detail.error, messages, messages.consultationUnavailable)} />
              <Button onClick={() => { void detail.refetch() }} type="button" variant="outline">{messages.suggestionRetry}</Button></>
          ) : detail.data === undefined ? (
            <Empty className="min-h-44 border"><EmptyHeader><EmptyMedia variant="icon"><ClipboardPenIcon aria-hidden="true" /></EmptyMedia><EmptyTitle>{messages.noConsultationCases}</EmptyTitle></EmptyHeader></Empty>
          ) : (
            <CaseDetail
              demoPresetNoiseReduction={demoPresetNoiseReduction}
              previsitProgress={<PrevisitProgressBadge progress={model.previsitProgress} messages={messages} />}
              previsit={showPrevisitHandoff ? {
                completed: detail.data.encounter.status === 'completed',
                consultationTurns: consulting ? detail.data.consultation?.turns : undefined,
                session,
                canWrite,
              } : undefined}
              pillContainer={dockConsultationPill ? consultationPillHost : (completionReview !== undefined || completionAction.success) ? null : undefined}
              investigationActionContext={{ session, views: detail.data.sameVisitReportViews, onRead: openReport, onClose: () => setReading(undefined),
                onSelectRequest: (kind, requestId) => selectInvestigation(kind, requestId),
                reading: reading?.caseId === detail.data.caseId ? reading.reportId : undefined, caseId: detail.data.caseId, patientId: detail.data.patient.id,
                encounterId: detail.data.encounter.id, patientName: detail.data.patient.name,
                onChanged: () => refreshCaseById(detail.data.caseId) }}
              patientActions={!canWrite || demoPresetNoiseReduction ? undefined : <><ClosureActions session={session} locale={locale} patientId={detail.data.patient.id} encounterId={detail.data.encounter.id}
                requests={[...detail.data.laboratoryRequests?.requests ?? [], ...detail.data.examinationRequests?.requests ?? [],
                  ...detail.data.imagingRequests?.requests ?? [], ...detail.data.pathologyRequests?.requests ?? []]} />
                {isDemoProfileCapabilityDisabled(session.demoProfile, 'care-plan') ? null : <CarePlanActions session={session} locale={locale} patientId={detail.data.patient.id} caseId={detail.data.caseId} controller={changesetController} />}
                {isDemoProfileCapabilityDisabled(session.demoProfile, 'inpatient') ? null : <InpatientReferral key={detail.data.encounter.id} encounterId={detail.data.encounter.id} encounterVersion={detail.data.encounter.versionId} locale={locale} session={session}
                  patient={detail.data.patient} registrationNumber={detail.data.registrationNumber} diagnosisConfirmation={detail.data.diagnosis?.confirmation} />}</>}
              clinicalDocumentUpdates={clinicalDocumentUpdates}
              onCompletionNavigateChange={setCompletionNavigateStable}
              onOpenCompletion={activeCaseId !== undefined && completion.data !== undefined && !completion.isPending && !completion.isError
                ? () => setCompletionReview({ caseId: activeCaseId, signature: completionSignature })
                : undefined}
              recommendationScope={pageScope}
              recommendationRevision={recommendationRevision}
              agentDraftHydrationRevisions={agentDraftHydrationRevisions[detail.data.caseId]
                ?? emptyDoctorAgentDraftHydrationRevisions}
              clinicalDocumentActions={{
                confirmVisitKind: {
                  error: confirmVisitKind.variables?.caseId === detail.data.caseId ? confirmVisitKind.error : null,
                  pending: confirmVisitKind.isPending && confirmVisitKind.variables?.caseId === detail.data.caseId,
                  onSubmit: input => confirmVisitKind.mutateAsync({ caseId: detail.data.caseId, ...input }),
                },
                cancelSign: {
                  error: cancelClinicalDocumentSign.variables?.caseId === detail.data.caseId ? cancelClinicalDocumentSign.error : null,
                  pending: cancelClinicalDocumentSign.isPending && cancelClinicalDocumentSign.variables?.caseId === detail.data.caseId,
                  onSubmit: previewId => cancelClinicalDocumentSign.mutate({ caseId: detail.data.caseId, previewId }),
                },
                save: {
                  error: saveDocumentDraft.variables?.caseId === detail.data.caseId ? saveDocumentDraft.error : null,
                  hasUnsavedChanges: hasUnsavedClinicalDocumentChanges,
                  onSubmit: document => saveDocumentDraft.mutate({ caseId: detail.data.caseId, document }),
                  pending: saveDocumentDraft.isPending && saveDocumentDraft.variables?.caseId === detail.data.caseId,
                  success: saveDocumentDraft.isSuccess && saveDocumentDraft.variables?.caseId === detail.data.caseId,
                },
                prepareSign: {
                  data: prepareClinicalDocumentSign.variables?.caseId === detail.data.caseId
                    ? prepareClinicalDocumentSign.data?.data
                    : undefined,
                  error: prepareClinicalDocumentSign.variables?.caseId === detail.data.caseId
                    ? prepareClinicalDocumentSign.error
                    : null,
                  onReset: () => {
                    const previewId = prepareClinicalDocumentSign.data?.data.previewId
                    if (previewId !== undefined) cancelClinicalDocumentSign.mutate({ caseId: detail.data.caseId, previewId })
                  },
                  onSubmit: document => prepareClinicalDocumentSign.mutate({
                    caseId: detail.data.caseId,
                    document,
                  }),
                  pending: prepareClinicalDocumentSign.isPending
                    && prepareClinicalDocumentSign.variables?.caseId === detail.data.caseId,
                },
                revise: {
                  error: reviseClinicalDocument.variables?.caseId === detail.data.caseId
                    ? reviseClinicalDocument.error
                    : null,
                  onSubmit: input => reviseClinicalDocument.mutate(input),
                  pending: reviseClinicalDocument.isPending
                    && reviseClinicalDocument.variables?.caseId === detail.data.caseId,
                  success: reviseClinicalDocument.isSuccess
                    && reviseClinicalDocument.variables?.caseId === detail.data.caseId,
                },
                sign: {
                  error: signStructuredDocument.variables?.caseId === detail.data.caseId
                    ? signStructuredDocument.error
                    : null,
                  onSubmit: preview => signStructuredDocument.mutate({
                    caseId: detail.data.caseId,
                    preview,
                  }),
                  pending: signStructuredDocument.isPending
                    && signStructuredDocument.variables?.caseId === detail.data.caseId,
                  success: signStructuredDocument.isSuccess
                    && signStructuredDocument.variables?.caseId === detail.data.caseId,
                },
              }}
              completion={completion}
              correctionTarget={correctionNavigation?.caseId === detail.data.caseId
                ? correctionNavigation.target
                : undefined}
              consultationAction={{
                ...(canWrite && session.worldMode === 'sandbox' && detail.data.status !== 'awaiting-doctor' && {
                  participate: async (mode, expectedConsultationVersion, answer) => {
                    const { caseId, encounter } = detail.data
                    try {
                      await apiMutation('/api/his/v1/doctor/consultation-participation', consultationModeResponseSchema,
                        { input: { mode, expectedConsultationVersion, caseId, encounterId: encounter.id, confirmed: true, answer } },
                        { idempotencyKey: crypto.randomUUID() })
                      askQuestion.reset()
                      retryPatientReply.reset()
                    } finally { await refreshCaseById(caseId) }
                  },
                }),
                error: retryPatientReply.variables?.caseId === detail.data.caseId && retryPatientReply.error !== null
                  ? retryPatientReply.error
                  : askQuestion.variables?.caseId === detail.data.caseId ? askQuestion.error : null,
                onAsk: message => askQuestion.mutate({ caseId: detail.data.caseId, message }),
                onRetry: () => retryPatientReply.mutate({ caseId: detail.data.caseId }),
                pending: (askQuestion.isPending && askQuestion.variables?.caseId === detail.data.caseId)
                  || (retryPatientReply.isPending && retryPatientReply.variables?.caseId === detail.data.caseId),
                ...(askQuestion.isPending && askQuestion.variables?.caseId === detail.data.caseId
                  ? { pendingMessage: askQuestion.variables.message } : {}),
              }}
              catalog={catalog}
              detail={detail.data}
              diagnosisActions={{
                confirm: {
                  error: confirmCaseDiagnosis.variables?.caseId === detail.data.caseId
                    ? confirmCaseDiagnosis.error
                    : null,
                  onSubmit: () => confirmCaseDiagnosis.mutate({ caseId: detail.data.caseId }),
                  pending: confirmCaseDiagnosis.isPending
                    && confirmCaseDiagnosis.variables?.caseId === detail.data.caseId,
                },
                save: {
                  error: saveCaseDiagnosis.variables?.caseId === detail.data.caseId
                    ? saveCaseDiagnosis.error
                    : null,
                  onSubmit: (entries, callbacks) => saveCaseDiagnosis.mutate({
                    caseId: detail.data.caseId,
                    entries,
                  }, callbacks),
                  pending: saveCaseDiagnosis.isPending
                    && saveCaseDiagnosis.variables?.caseId === detail.data.caseId,
                  savedRevision: saveCaseDiagnosis.isSuccess
                    && saveCaseDiagnosis.variables?.caseId === detail.data.caseId
                    ? JSON.stringify(saveCaseDiagnosis.variables.entries)
                    : undefined,
                  success: saveCaseDiagnosis.isSuccess
                    && saveCaseDiagnosis.variables?.caseId === detail.data.caseId,
                },
              }}
              indicationCode={resolvedIndicationCode}
              key={detail.data.caseId}
              laboratoryCatalog={laboratoryCatalog}
              laboratoryItemId={resolvedLaboratoryItemId}
              imagingActions={{
                canCorrect: canCorrectReports,
                hasSignedRecord: (detail.data.clinicalDocument?.signed.length ?? 0) > 0,
                onChanged: () => refreshCaseById(detail.data.caseId),
                onNavigateToRecord: () => setActiveCaseSection('record'),
                session,
                // 进行中就诊允许插入病历草稿；已签署首版病历时写入修订草稿，完诊前须提交修订签名或放弃修订草稿。
                ...(detail.data.encounter.status !== 'in-progress'
                  ? {}
                  : {
                    onInsertSummary: (request, report) => {
                      const document = workingClinicalDocuments[detail.data.caseId]
                        ?? createWorkingClinicalDocument(detail.data)
                      const insertion = insertImagingReportSummary(document.auxiliaryExamination, request.service.name, {
                        impression: report.impression,
                        issuedLabel: formatClinicalDateTime(report.issuedAt, 'zh-CN'),
                        revisionNumber: report.revisionNumber,
                      })
                      if (insertion.status === 'inserted') {
                        const nextDocument = { ...document, auxiliaryExamination: insertion.text }
                        setWorkingClinicalDocuments(current => ({
                          ...current,
                          [detail.data.caseId]: nextDocument,
                        }))
                        if (clinicalProposalEnabled) {
                          void changesetController.enqueueEdit([{
                            groupKind: 'clinical-note',
                            action: 'patch',
                            operations: [{ kind: 'set', fieldPath: 'clinicalNote.auxiliaryExamination', value: insertion.text }],
                          }]).catch(() => {})
                        }
                      }
                      return insertion.status
                    },
                  }),
                view: imagingView,
              }}
              pathologyActions={{
                canCorrect: canCorrectReports,
                hasSignedRecord: (detail.data.clinicalDocument?.signed.length ?? 0) > 0,
                onChanged: () => refreshCaseById(detail.data.caseId),
                onNavigateToRecord: () => setActiveCaseSection('record'),
                session,
                ...(detail.data.encounter.status !== 'in-progress'
                  ? {}
                  : {
                    onInsertSummary: (request, report) => {
                      const document = workingClinicalDocuments[detail.data.caseId]
                        ?? createWorkingClinicalDocument(detail.data)
                      const insertion = insertImagingReportSummary(document.auxiliaryExamination, request.service.name, {
                        impression: report.diagnosis,
                        issuedLabel: formatClinicalDateTime(report.issuedAt, 'zh-CN'),
                        reportKind: '病理会诊报告',
                        revisionNumber: report.revisionNumber,
                      })
                      if (insertion.status === 'inserted') {
                        const nextDocument = { ...document, auxiliaryExamination: insertion.text }
                        setWorkingClinicalDocuments(current => ({
                          ...current,
                          [detail.data.caseId]: nextDocument,
                        }))
                        if (clinicalProposalEnabled) {
                          void changesetController.enqueueEdit([{
                            groupKind: 'clinical-note',
                            action: 'patch',
                            operations: [{ kind: 'set', fieldPath: 'clinicalNote.auxiliaryExamination', value: insertion.text }],
                          }]).catch(() => {})
                        }
                      }
                      return insertion.status
                    },
                  }),
                // 切片的阅片状态与放射影像共用：都按申请和报告标识记录。
                view: imagingView,
              }}
              investigationView={investigationView}
              onSelectInvestigation={selectInvestigation}
              onSelectInvestigationRequest={selectInvestigationRequest}
              laboratoryRequestActions={{
                correct: {
                  allowed: canCorrectReports,
                  error: correctReport.variables?.caseId === detail.data.caseId
                    && detail.data.laboratoryRequests?.requests.some(request => (
                      request.id === correctReport.variables?.request.id
                      && request.report?.diagnosticReportId
                      === correctReport.variables?.request.report?.diagnosticReportId
                    )) === true
                    ? correctReport.error
                    : null,
                  ...(correctReport.variables === undefined
                    ? {}
                    : { lastRequestId: correctReport.variables.request.id }),
                  onSubmit: (request, input) => correctReport.mutate({
                    caseId: detail.data.caseId,
                    input,
                    request,
                  }),
                  pending: correctReport.isPending
                    && correctReport.variables?.caseId === detail.data.caseId,
                  ...(correctReport.isPending
                    && correctReport.variables?.caseId === detail.data.caseId
                    ? { pendingRequestId: correctReport.variables.request.id }
                    : {}),
                  ...(correctReport.isSuccess
                    && correctReport.variables?.caseId === detail.data.caseId
                    ? { successRequestId: correctReport.variables.request.id }
                    : {}),
                },
                deleteDraft: {
                  error: deleteRequestDraft.variables === detail.data.caseId
                    ? deleteRequestDraft.error
                    : null,
                  onSubmit: () => deleteRequestDraft.mutate(detail.data.caseId),
                  pending: deleteRequestDraft.isPending
                    && deleteRequestDraft.variables === detail.data.caseId,
                  ...(deleteRequestDraft.data === undefined
                    || deleteRequestDraft.variables !== detail.data.caseId
                    ? {}
                    : {
                      success: {
                        caseId: detail.data.caseId,
                        draftVersion: deleteRequestDraft.data.data.draftVersion,
                      },
                    }),
                },
                issue: {
                  error: issueRequest.variables?.caseId === detail.data.caseId
                    ? issueRequest.error
                    : null,
                  onSubmit: () => issueRequest.mutate({ caseId: detail.data.caseId }),
                  pending: issueRequest.isPending
                    && issueRequest.variables?.caseId === detail.data.caseId,
                  ...(issueRequest.variables?.caseId === detail.data.caseId && issueRequest.data !== undefined
                    ? { successRequestId: issueRequest.data.data.request.id } : {}),
                },
                save: {
                  error: saveLaboratoryRequest.variables?.caseId === detail.data.caseId
                    ? saveLaboratoryRequest.error
                    : null,
                  onSubmit: override => saveLaboratoryRequest.mutate({ caseId: detail.data.caseId, ...(override === undefined ? {} : { override }) }),
                  pending: saveLaboratoryRequest.isPending
                    && saveLaboratoryRequest.variables?.caseId === detail.data.caseId,
                },
              }}
              locale={locale}
              messages={messages}
              onClinicalDocumentChange={document => {
                clinicalDocumentUpdates.onEdit(detail.data.caseId, document)
                setWorkingClinicalDocuments(current => ({
                  ...current,
                  [detail.data.caseId]: document,
                }))
              }}
              onIndicationChange={setIndicationCode}
              onCorrectionNavigationHandled={onCorrectionNavigationHandled}
              onLaboratoryItemChange={(value) => {
                setLaboratoryItemId(value)
                setIndicationCode('')
              }}
              onIssueOrder={() => {
                onSelectedCaseIdChange(detail.data.caseId)
                issueOrder.mutate({ caseId: detail.data.caseId })
              }}
              onPreviewSign={() => previewSign.mutate({ caseId: detail.data.caseId })}
              prescriptionActions={{
                confirmNoMedication: {
                  error: confirmCaseNoMedication.variables?.caseId === detail.data.caseId
                    ? confirmCaseNoMedication.error
                    : null,
                  onSubmit: () => confirmCaseNoMedication.mutate({ caseId: detail.data.caseId }),
                  pending: confirmCaseNoMedication.isPending
                    && confirmCaseNoMedication.variables?.caseId === detail.data.caseId,
                },
                deleteDraft: {
                  data: removePrescriptionDraft.variables?.caseId === detail.data.caseId
                    && removePrescriptionDraft.data !== undefined
                    ? {
                      caseId: detail.data.caseId,
                      draftVersion: removePrescriptionDraft.data.data.draftVersion,
                    }
                    : undefined,
                  error: removePrescriptionDraft.variables?.caseId === detail.data.caseId
                    ? removePrescriptionDraft.error
                    : null,
                  onSubmit: () => removePrescriptionDraft.mutate({ caseId: detail.data.caseId }),
                  pending: removePrescriptionDraft.isPending
                    && removePrescriptionDraft.variables?.caseId === detail.data.caseId,
                },
                issue: {
                  error: issueCasePrescription.variables?.caseId === detail.data.caseId
                    ? issueCasePrescription.error
                    : null,
                  onSubmit: clinicalOverride => issueCasePrescription.mutate({
                    caseId: detail.data.caseId,
                    clinicalOverride,
                  }),
                  pending: issueCasePrescription.isPending
                    && issueCasePrescription.variables?.caseId === detail.data.caseId,
                },
                saveDraft: {
                  error: savePrescription.variables?.caseId === detail.data.caseId
                    ? savePrescription.error
                    : null,
                  onSubmit: items => savePrescription.mutate({
                    caseId: detail.data.caseId,
                    items,
                  }),
                  pending: savePrescription.isPending
                    && savePrescription.variables?.caseId === detail.data.caseId,
                  savedRevision: savePrescription.isSuccess
                    && savePrescription.variables?.caseId === detail.data.caseId
                    ? JSON.stringify(savePrescription.variables.items)
                    : undefined,
                  success: savePrescription.isSuccess
                    && savePrescription.variables?.caseId === detail.data.caseId,
                },
                withdrawNoMedication: {
                  error: withdrawCaseNoMedication.variables?.caseId === detail.data.caseId
                    ? withdrawCaseNoMedication.error : null,
                  onSubmit: conclusionId => withdrawCaseNoMedication.mutate({ caseId: detail.data.caseId, conclusionId }),
                  pending: withdrawCaseNoMedication.isPending && withdrawCaseNoMedication.variables?.caseId === detail.data.caseId,
                },
                withdraw: {
                  error: withdrawCasePrescription.variables?.caseId === detail.data.caseId
                    ? withdrawCasePrescription.error
                    : null,
                  onSubmit: prescriptionId => {
                    withdrawCasePrescription.mutate({
                      caseId: detail.data.caseId,
                      prescriptionId,
                    })
                  },
                  pending: withdrawCasePrescription.isPending
                    && withdrawCasePrescription.variables?.caseId === detail.data.caseId,
                  pendingPrescriptionId: withdrawCasePrescription.isPending
                    && withdrawCasePrescription.variables?.caseId === detail.data.caseId
                    ? withdrawCasePrescription.variables?.prescriptionId
                    : undefined,
                },
              }}
              referenceCatalogSearches={referenceCatalogSearches}
              onSaveDraft={input => saveDraft.mutate({ caseId: detail.data.caseId, ...input })}
              onSaveRevisit={input => saveRevisit.mutate({ caseId: detail.data.caseId, ...input })}
              onSign={() => {
                onSelectedCaseIdChange(detail.data.caseId)
                completeSign.mutate({ caseId: detail.data.caseId })
              }}
              onStart={() => start.mutate({ caseId: detail.data.caseId })}
              onStartRevisit={() => beginRevisit.mutate({ caseId: detail.data.caseId })}
              issueOrderError={issueOrder.variables?.caseId === detail.data.caseId ? issueOrder.error : null}
              issueOrderPending={issueOrder.isPending && issueOrder.variables?.caseId === detail.data.caseId}
              saveDraftError={saveDraft.variables?.caseId === detail.data.caseId ? saveDraft.error : null}
              saveDraftPending={saveDraft.isPending && saveDraft.variables?.caseId === detail.data.caseId}
              saveDraftSuccess={saveDraft.isSuccess && saveDraft.variables?.caseId === detail.data.caseId}
              saveRevisitError={saveRevisit.variables?.caseId === detail.data.caseId ? saveRevisit.error : null}
              saveRevisitPending={saveRevisit.isPending && saveRevisit.variables?.caseId === detail.data.caseId}
              saveRevisitSuccess={saveRevisit.isSuccess && saveRevisit.variables?.caseId === detail.data.caseId}
              signCompleted={completeSign.isSuccess && completeSign.variables?.caseId === detail.data.caseId}
              signError={completeSign.variables?.caseId === detail.data.caseId ? completeSign.error : null}
              signPending={completeSign.isPending && completeSign.variables?.caseId === detail.data.caseId}
              signPreview={previewSign.variables?.caseId === detail.data.caseId
                ? previewSign.data?.data
                : undefined}
              signPreviewError={previewSign.variables?.caseId === detail.data.caseId ? previewSign.error : null}
              signPreviewPending={previewSign.isPending && previewSign.variables?.caseId === detail.data.caseId}
              startError={start.variables?.caseId === detail.data.caseId ? start.error : null}
              startPending={start.isPending && start.variables?.caseId === detail.data.caseId}
              startRevisitError={beginRevisit.variables?.caseId === detail.data.caseId
                ? beginRevisit.error
                : null}
              startRevisitPending={beginRevisit.isPending
                && beginRevisit.variables?.caseId === detail.data.caseId}
              paperMeta={outpatientPaperMeta}
              workingClinicalDocument={workingClinicalDocuments[detail.data.caseId]
                ?? createWorkingClinicalDocument(detail.data)}
            />
          )}
        </DoctorCaseDetailRegion>
      </DoctorWorkspaceLayout>
    </DoctorPreparationProvider></DoctorDraftMarksProvider></OutpatientChangesetProvider>
  )

}
