import type { ClinicalChangesetInvestigationKind } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalPromptCard, OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DoctorCaseSection } from '@clinmesh/contracts/doctor-history'
import type {
  CaseLaboratoryCatalogSearch,
  ClinicalCatalog,
  ClinicalDocumentContent,
  DoctorCaseDetail,
  EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { getClinicalPrompts } from '../../shell/api-client.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { diseasePackKeys, useClinicalPrompts } from '../cds/index.ts'
import { AdviceCards } from './advice-cards.tsx'
import { AdviceReports, type NewAdviceDocument } from './advice-reports.tsx'
import type { AdviceDraftLocateTarget } from './outpatient-advice-drafts-section.tsx'

const loadAdviceReview = () => import('./advice-review.tsx').then(mod => ({ default: mod.AdviceReview }))
const loadAdviceLegacyPrompts = () => import('./advice-legacy-prompts.tsx').then(mod => ({ default: mod.AdviceLegacyPrompts }))
const AdviceReview = lazyWorkspace(loadAdviceReview, 'parent')
const AdviceLegacyPrompts = lazyWorkspace(loadAdviceLegacyPrompts, 'parent')

type Turns = NonNullable<DoctorCaseDetail['consultation']>['turns']

function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => setVisible(true), delayMs)
    return () => window.clearTimeout(timer)
  }, [active, delayMs])
  return active && visible
}

function currentCards(query: ReturnType<typeof useClinicalPrompts>, caseId: string): ClinicalPromptCard[] {
  if (!query.isSuccess || query.data.subjectKind !== 'outpatient' || query.data.subjectId !== caseId) return []
  return query.data.cards.filter(card => !card.stale && card.status === 'active' && !card.dismissal && card.knowledgeStatus !== 'retired')
}

interface StableAdviceSnapshot {
  scopeKey: string
  adviceRevisions: OutpatientAdviceRevision[]
}

export function ClinicalAdvice({
  detail,
  newDocument,
  caseId,
  patientId,
  locale,
  scope,
  revision,
  turns,
  appendHistory,
  history = '',
  onReviewAssessment,
  onReadReport,
  catalog,
  laboratoryCatalog,
  resolvedLaboratoryItems,
  investigationServiceNames,
  investigationServiceLookupPending,
  completion,
  workingDocument,
  onNavigateSection,
  onOpenCompletion,
  activeSection,
}: {
  onReadReport?: ((reportId: string) => void) | undefined
  onReviewAssessment?: (() => void) | undefined
  caseId: string
  newDocument?: NewAdviceDocument | undefined
  detail?: DoctorCaseDetail
  patientId?: string
  locale: WorkspaceLocale
  scope: string
  revision: string
  history?: string
  appendHistory?: ((value: string) => void) | undefined
  turns: Turns
  activeSection?: DoctorCaseSection | undefined
  catalog?: ClinicalCatalog | undefined
  laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  resolvedLaboratoryItems?: readonly CaseLaboratoryCatalogSearch['items'][number][] | undefined
  investigationServiceNames?: ReadonlyMap<string, string> | undefined
  investigationServiceLookupPending?: Readonly<Partial<Record<ClinicalChangesetInvestigationKind, boolean>>> | undefined
  completion?: EncounterCompletionPreview | undefined
  workingDocument?: ClinicalDocumentContent | undefined
  onNavigateSection?: ((target: AdviceDraftLocateTarget) => void) | undefined
  onOpenCompletion?: (() => void) | undefined
}) {
  const target = { kind: 'outpatient', caseId } as const
  const prompt = { timing: 'encounter-open', includeDismissed: true } as const
  const open = useClinicalPrompts(target, scope, prompt, { revision })
  const client = useQueryClient()
  const retry = useMutation({
    mutationFn: () => getClinicalPrompts(target, { ...prompt, retryAdvice: true }),
    retry: false,
    onSuccess: data => {
      if (data.subjectKind === 'outpatient' && data.subjectId === caseId) {
        client.setQueryData(diseasePackKeys.prompts(scope, target, prompt, revision), data)
      }
    },
  })
  const report = useClinicalPrompts(target, scope, { timing: 'report-arrived' }, { revision })
  const cards = new Map([...currentCards(open, caseId), ...currentCards(report, caseId)].map(card => [card.cardId, card]))
  const ruleOutItems = [...cards.values()].flatMap(card => card.category === 'rule-out-checklist' ? card.ruleOutItems : [])
  const isRefreshing = open.isFetching || open.isPlaceholderData || report.isFetching || report.isPlaceholderData
  const showUpdating = useDelayedFlag(isRefreshing, 300)

  const selectionScope = JSON.stringify([scope, caseId, patientId, detail?.encounter.id])
  const stableRef = useRef<StableAdviceSnapshot>({ scopeKey: selectionScope, adviceRevisions: [] })
  const bundle = open.data?.subjectKind === 'outpatient' && open.data.subjectId === caseId
    && detail?.caseId === caseId && detail.patient.id === patientId ? open.data : undefined
  const revisions = bundle?.adviceHistory?.filter(entry => entry.patientId === patientId && entry.encounterId === detail?.encounter.id) ?? []
  if (open.isSuccess && !open.isPlaceholderData) stableRef.current = { scopeKey: selectionScope, adviceRevisions: revisions }
  const adviceRevisions = revisions.length || stableRef.current.scopeKey !== selectionScope ? revisions : stableRef.current.adviceRevisions
  const reports = detail?.caseId === caseId && detail.patient.id === patientId
    ? <AdviceReports detail={detail} locale={locale} onRead={onReadReport} onReview={onReviewAssessment} /> : null

  if (adviceRevisions[0]?.general || bundle?.adviceRun || (detail && (open.isPending || open.isError) && !adviceRevisions.length)) {
    const isInitialAdviceLoad = adviceRevisions.length === 0 && (open.isPending || open.isFetching)
    const adviceUpdating = retry.isPending || bundle?.adviceRun?.status === 'running' || isInitialAdviceLoad
    return (
      <AdviceCards
        activeSection={activeSection}
        ruleOutItems={ruleOutItems}
        catalog={catalog}
        completion={completion}
        detail={detail}
        investigationServiceLookupPending={investigationServiceLookupPending}
        investigationServiceNames={investigationServiceNames}
        laboratoryCatalog={laboratoryCatalog}
        newDocument={newDocument}
        key={selectionScope}
        caseId={caseId}
        locale={locale}
        onNavigateSection={onNavigateSection}
        onOpenCompletion={onOpenCompletion}
        onReadReport={onReadReport}
        onReviewAssessment={onReviewAssessment}
        resolvedLaboratoryItems={resolvedLaboratoryItems}
        revision={revision}
        scope={scope}
        revisions={adviceRevisions}
        loading={open.isPending}
        updating={adviceUpdating}
        refreshError={open.isError || bundle?.adviceRun?.status === 'failed'}
        onRetry={() => retry.mutate()}
        workingDocument={workingDocument}
      />
    )
  }

  if (adviceRevisions.length) {
    return (
      <div className="space-y-3 p-3" data-advice-rail-scope={caseId}>
        {reports}
        <AdviceReview
          key={selectionScope}
          caseId={caseId}
          revisions={adviceRevisions}
          updating={showUpdating}
          refreshError={open.isError}
          onRetry={() => { void open.refetch() }}
        />
      </div>
    )
  }

  return (
    <AdviceLegacyPrompts
      key={selectionScope}
      appendHistory={appendHistory}
      cards={cards}
      caseId={caseId}
      history={history}
      isRefreshing={isRefreshing}
      locale={locale}
      onRetry={() => {
        if (open.isError) void open.refetch()
        if (report.isError) void report.refetch()
      }}
      openIsError={open.isError}
      openIsFetching={open.isFetching}
      patientId={patientId}
      reportIsError={report.isError}
      reportIsFetching={report.isFetching}
      reports={reports}
      revision={revision}
      scope={scope}
      turns={turns}
    />
  )
}
