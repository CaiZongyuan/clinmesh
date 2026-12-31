import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardListIcon,
  MessageSquareTextIcon,
} from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import type { PrevisitSuspectedRisk } from '@clinmesh/contracts/previsit-task'
import { visitFactsSchema, type VisitFact } from '@clinmesh/contracts/visit-facts'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { apiGet } from '../../shell/api-client.ts'
import { useClinicalNow } from '../../shell/clinical-date-time.ts'
import { createPreloadableLoader, lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import {
  buildPrevisitImportDrafts,
  getLatestActiveImportBatch,
  usePrevisitImportStore,
  type PrevisitImportableField,
} from './previsit-import-mapper.ts'
import { captureEditableFocusSnapshot, type FocusRestoreSnapshot } from './source-window.tsx'
import {
  formatFactSubject,
  formatVisitFactLabel,
  groupFactsByStatus,
  hasRenderableHandoff,
  isHandoffDegraded,
  pendingDocumentClues,
} from './previsit-handoff-format.ts'

const Documents = lazyWorkspace(() => import('./external-documents.tsx'), 'overlay')
const loadPrevisitImportDialog = () => import('./previsit-import-dialog.tsx').then(mod => ({ default: mod.PrevisitImportDialog }))
const LazyPrevisitImportDialog = lazyWorkspace(loadPrevisitImportDialog, 'overlay')
const LazyPrevisitRawDialog = lazyWorkspace(() => import('./previsit-raw-dialog.tsx'), 'overlay')
const previsitHandoffDrawerLoader = createPreloadableLoader(() => import('./previsit-handoff-drawer.tsx'))
const LazyPrevisitHandoffDrawer = lazyWorkspace(
  previsitHandoffDrawerLoader,
  'parent',
  ({ zh }) => (
    <section className="overflow-hidden rounded-lg border border-border bg-card px-3 py-2.5 text-xs text-muted-foreground" role="status">
      {zh ? '正在展开诊前交接…' : 'Opening previsit handoff…'}
    </section>
  ),
)

// Remember standalone expanded preference per case across tab switches (default collapsed).
const expandedStateByCase = new Map<string, boolean>()

registerSignOutCleanup(() => {
  expandedStateByCase.clear()
})

export type PrevisitConsultationAnswer = Pick<
  NonNullable<DoctorCaseDetail['consultation']>['turns'][number],
  'sequence' | 'messageText' | 'speaker' | 'kind' | 'source'
>

export interface PrevisitReferenceConfig {
  readonly completed?: boolean | undefined
  readonly session: SessionContext
  readonly consultationTurns?: readonly PrevisitConsultationAnswer[] | undefined
  readonly canWrite: boolean
}

export interface PrevisitReferenceBadge {
  readonly text: string
  readonly variant: 'warning' | 'info' | 'secondary'
}

export interface PrevisitReferenceTriggerMeta {
  readonly key: 'previsit-handoff' | 'consultation-facts'
  readonly label: string
  readonly summary?: string | undefined
  readonly badges: readonly PrevisitReferenceBadge[]
  readonly tone: 'default' | 'warning'
}

export interface PrevisitReferenceState {
  readonly kind: 'handoff' | 'consultation-facts' | 'error' | null
  readonly preloadDrawer: () => void
  readonly triggerMeta: PrevisitReferenceTriggerMeta | null
  readonly renderDrawer: (onCollapse?: () => void) => ReactNode
  readonly modals: ReactNode
}

function consultationSources(fact: VisitFact, caseId: string) {
  return fact.sources.filter(source => source.kind === 'patient' && source.sessionId === caseId)
}

function formatFactCountsSummary(
  grouped: ReturnType<typeof groupFactsByStatus>,
  zh: boolean,
): string | undefined {
  const parts = [
    grouped.present.length > 0 ? (zh ? `存在 ${grouped.present.length}` : `Present ${grouped.present.length}`) : undefined,
    grouped.absent.length > 0 ? (zh ? `否认 ${grouped.absent.length}` : `Denied ${grouped.absent.length}`) : undefined,
    grouped.unknown.length > 0 ? (zh ? `不详 ${grouped.unknown.length}` : `Unknown ${grouped.unknown.length}`) : undefined,
    grouped.notAsked.length > 0 ? (zh ? `未问及 ${grouped.notAsked.length}` : `Not asked ${grouped.notAsked.length}`) : undefined,
  ].filter((part): part is string => part !== undefined)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

export function usePrevisitReferenceState({
  config,
  caseId,
  patientId,
  scope,
  zh,
}: {
  config?: PrevisitReferenceConfig | undefined
  caseId: string
  patientId: string
  scope: string
  zh: boolean
}): PrevisitReferenceState {
  const enabled = config !== undefined
  const completed = config?.completed ?? false
  const canWrite = config?.canWrite ?? false
  const consultationTurns = config?.consultationTurns ?? []
  const actor = config?.session.actor
  const workspaceId = actor?.workspaceId ?? ''
  const epoch = actor?.epoch ?? ''
  const actorId = actor?.actorId ?? ''
  const practitionerRoleId = actor?.practitionerRoleId
  const scenarioRunId = actor?.scenarioRunId

  const now = useClinicalNow()
  const locale = zh ? 'zh-CN' : 'en-US'
  const autoPromptKey = `${workspaceId}:${epoch}:${scenarioRunId ?? ''}:${actorId}:${caseId}`
  const changesetContext = useOutpatientChangeset()

  const editorBridge = usePrevisitImportStore(state => state.bridges[caseId])
  const batchesForCase = usePrevisitImportStore(state => state.batchesByCase[caseId])
  const rawFeedback = usePrevisitImportStore(state => state.feedbackByCase[caseId])
  const feedback = rawFeedback && (!rawFeedback.scopeKey || rawFeedback.scopeKey === scope)
    ? rawFeedback
    : undefined
  const hasAutoPrompted = usePrevisitImportStore(state => Boolean(state.autoPrompted[autoPromptKey]))
  const markAutoPrompted = usePrevisitImportStore(state => state.markAutoPrompted)
  const activeBatch = useMemo(
    () => getLatestActiveImportBatch(batchesForCase, scope),
    [batchesForCase, scope],
  )

  const [rawView, setRawView] = useState<{
    open: boolean
    fact?: VisitFact | undefined
    risk?: PrevisitSuspectedRisk | undefined
  }>({ open: false })
  const [docWindow, setDocWindow] = useState<{ open: boolean; documentId?: string | undefined }>({ open: false })
  const [restoreTarget, setRestoreTarget] = useState<FocusRestoreSnapshot | undefined>(undefined)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [importPending, setImportPending] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)

  const previsitQuery = useQuery({
    enabled,
    queryKey: ['previsit', workspaceId, epoch, scenarioRunId, actorId, practitionerRoleId, caseId],
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/previsit`,
      previsitSummarySchema,
      signal,
      { practitionerRoleId },
    ),
    retry: false,
    refetchInterval: query => (enabled && !completed && Boolean(query.state.data?.handoff) ? 5000 : false),
  })

  const answers = consultationTurns.filter(turn => turn.kind === 'text' && turn.speaker === 'patient' && turn.source !== 'persona-opening')
  const currentFacts = useQuery({
    queryKey: ['visit-facts', scope, caseId, answers.at(-1)?.sequence],
    enabled: enabled && canWrite && answers.length > 0,
    retry: false,
    refetchInterval: 5000,
    queryFn: ({ signal }) => apiGet(
      `/api/clinical-evidence/cases/${encodeURIComponent(caseId)}/visit-facts`,
      visitFactsSchema,
      signal,
      { practitionerRoleId },
    ),
  })

  const documentsQuery = useQuery({
    enabled: enabled && !completed,
    queryKey: ['external-documents', scope, caseId],
    gcTime: 0,
    retry: false,
    refetchInterval: 15000,
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/external-documents`,
      externalDocumentsSchema,
      signal,
      { practitionerRoleId },
    ),
  })

  const handoff = previsitQuery.data?.handoff
  const supplements = previsitQuery.data?.supplements ?? []
  const unorganizedMessages = handoff?.unorganizedMessages ?? []
  const suspectedRisks = handoff?.suspectedRisks ?? []
  const activeDocuments = (documentsQuery.data?.documents ?? []).filter(doc => !doc.hasSupplement)
  const pendingDocuments = activeDocuments.filter(doc => doc.available && !(doc.accepted && doc.accepted.length > 0))
  const live = currentFacts.data?.facts

  const importableDrafts = useMemo(
    () => buildPrevisitImportDrafts({ handoff, liveFacts: live, zh }),
    [handoff, live, zh],
  )

  const recordSigned = Boolean(editorBridge?.isSigned)
  const changesetWritable = changesetContext !== null
    && changesetContext.clinicalProposalEnabled
    && !changesetContext.controller.changesetQuery.isPending
    && changesetContext.controller.changeset?.status !== 'closed'

  const canManuallyImport = enabled
    && canWrite
    && !completed
    && !recordSigned
    && importableDrafts.length > 0
    && editorBridge !== undefined
    && editorBridge.canImport
    && changesetWritable

  const anyImportedUnedited = useMemo(() => {
    if (!activeBatch || !editorBridge) return false
    return activeBatch.importedFields.some(field => {
      const record = activeBatch.fields[field]
      return record !== undefined && (editorBridge.currentValues[field] ?? '') === record.importedValue
    })
  }, [activeBatch, editorBridge])

  const handoffKey = handoff
    ? `${handoff.handedAt}:${handoff.visitFacts.version}:${handoff.messages.length}`
    : ''

  useEffect(() => {
    if (!enabled || !previsitQuery.isSuccess || !handoff) return
    if (importableDrafts.length === 0) return
    if (!canWrite || completed) return
    if (!changesetWritable) return
    if (!editorBridge || !editorBridge.canImport || editorBridge.isSigned || editorBridge.hasDoctorNoteContent) return
    if (activeBatch) return
    if (hasAutoPrompted) return
    markAutoPrompted(autoPromptKey)
    setImportError(null)
    setImportDialogOpen(true)
  }, [
    activeBatch,
    autoPromptKey,
    canWrite,
    changesetWritable,
    completed,
    editorBridge,
    enabled,
    handoff,
    hasAutoPrompted,
    importableDrafts.length,
    markAutoPrompted,
    previsitQuery.isSuccess,
  ])

  const openRaw = (fact?: VisitFact, risk?: PrevisitSuspectedRisk) => {
    setRawView({ open: true, fact, risk })
  }

  const handleConfirmImport = async (selectedFields: readonly PrevisitImportableField[]) => {
    if (!editorBridge || selectedFields.length === 0) return
    setImportPending(true)
    setImportError(null)
    try {
      await editorBridge.applyImport({
        drafts: importableDrafts,
        selectedFields,
        handoffKey,
        scopeKey: scope,
      })
      markAutoPrompted(autoPromptKey)
      setImportDialogOpen(false)
    } catch (error) {
      setImportError(error instanceof Error ? error.message : (zh ? '导入失败，请稍后重试。' : 'Import failed. Please retry.'))
    } finally {
      setImportPending(false)
    }
  }

  const handleRevertImport = async () => {
    if (!editorBridge || !activeBatch) return
    setImportPending(true)
    setImportError(null)
    try {
      await editorBridge.revertImport(activeBatch.batchId)
    } catch (error) {
      setImportError(error instanceof Error ? error.message : (zh ? '撤回失败，请稍后重试。' : 'Undo failed. Please retry.'))
    } finally {
      setImportPending(false)
    }
  }

  const modals = (
    <>
      {rawView.open ? (
        <LazyPrevisitRawDialog
          caseId={caseId}
          handoff={handoff}
          answers={answers}
          practitionerRoleId={practitionerRoleId}
          recordSigned={recordSigned}
          selectedFact={rawView.fact}
          selectedRisk={rawView.risk}
          supplements={supplements}
          unorganizedMessages={unorganizedMessages}
          zh={zh}
          restoreTarget={restoreTarget}
          close={() => {
            setRawView({ open: false })
            setRestoreTarget(undefined)
          }}
        />
      ) : null}
      {docWindow.open ? (
        <Documents
          caseId={caseId}
          patientId={patientId}
          scope={scope}
          canWrite={canWrite}
          zh={zh}
          initialDocumentId={docWindow.documentId}
          restoreTarget={restoreTarget}
          close={() => {
            setDocWindow({ open: false })
            setRestoreTarget(undefined)
          }}
        />
      ) : null}
      {importDialogOpen && editorBridge && importableDrafts.length > 0 ? (
        <LazyPrevisitImportDialog
          open={importDialogOpen}
          onOpenChange={nextOpen => {
            if (!nextOpen) markAutoPrompted(autoPromptKey)
            setImportDialogOpen(nextOpen)
          }}
          drafts={importableDrafts}
          fieldStates={editorBridge.fieldStates}
          simulated={Boolean(handoff?.simulation)}
          reviewedByPatient={Boolean(handoff?.reviewed && !handoff.simulation)}
          pending={importPending}
          error={importError}
          zh={zh}
          onConfirm={fields => { void handleConfirmImport(fields) }}
        />
      ) : null}
    </>
  )

  const preloadDrawer = () => {
    previsitHandoffDrawerLoader.preload()
  }

  if (!enabled) {
    return {
      kind: null,
      preloadDrawer,
      triggerMeta: null,
      renderDrawer: () => null,
      modals,
    }
  }

  if (previsitQuery.isError) {
    const label = zh ? '诊前交接' : 'Previsit handoff'
    return {
      kind: 'error',
      preloadDrawer,
      triggerMeta: {
        key: 'previsit-handoff',
        label,
        summary: zh ? '暂不可用' : 'Unavailable',
        badges: [],
        tone: 'warning',
      },
      renderDrawer: onCollapse => (
        <section
          aria-label={label}
          className="overflow-hidden rounded-lg border border-border bg-card text-sm"
        >
          <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
            <ClipboardListIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
            <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>
            {onCollapse === undefined ? null : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-expanded={true}
                className="ml-auto h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={onCollapse}
              >
                <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '收起' : 'Collapse'}</span>
              </Button>
            )}
          </header>
          <p className="px-3 py-2 text-xs text-warning" role="status">
            {zh ? '诊前交接暂不可用，请当面核对。' : 'Previsit handoff unavailable. Verify in person.'}
          </p>
        </section>
      ),
      modals,
    }
  }

  const consultationFacts = live?.filter(fact => consultationSources(fact, caseId).length > 0) ?? []
  const displayFacts = handoff && !isHandoffDegraded(handoff)
    ? (live ?? handoff.visitFacts.facts)
    : consultationFacts
  const grouped = groupFactsByStatus(displayFacts)
  const allFactRows: ReadonlyArray<{
    readonly key: 'present' | 'absent' | 'unknown' | 'not-asked'
    readonly label: string
    readonly items: readonly VisitFact[]
    readonly variant: 'present' | 'muted' | 'dashed'
  }> = [
    { key: 'present', label: zh ? '存在' : 'Present', items: grouped.present, variant: 'present' },
    { key: 'absent', label: zh ? '否认' : 'Denied', items: grouped.absent, variant: 'muted' },
    { key: 'unknown', label: zh ? '不详' : 'Unknown', items: grouped.unknown, variant: 'muted' },
    { key: 'not-asked', label: zh ? '未问及' : 'Not asked', items: grouped.notAsked, variant: 'dashed' },
  ]
  const factRows = allFactRows.filter(row => row.items.length > 0)
  const factCountsSummary = formatFactCountsSummary(grouped, zh)

  const renderFactsList = (withTopBorder: boolean) => (
    factRows.length > 0 ? (
      <div className={cn('px-3.5 py-2', withTopBorder && 'border-t border-border/70')}>
        {factRows.map(row => (
          <div
            key={row.key}
            className="grid grid-cols-[52px_1fr] items-baseline gap-2.5 py-1"
          >
            <span className="text-[12.5px] text-muted-foreground">{row.label}</span>
            <div className="flex flex-wrap gap-1.5">
              {row.items.map(fact => {
                const hasNonPatientSource = fact.sources.some(src => src.kind !== 'patient')
                return (
                  <Button
                    key={fact.factId}
                    type="button"
                    variant="ghost"
                    size="xs"
                    className={cn(
                      'h-auto min-h-6 gap-1 rounded-[5px] px-2 py-0.5 text-[13px] font-normal whitespace-normal text-left hover:border-info/50',
                      row.variant === 'present'
                        && 'border border-transparent bg-secondary text-foreground hover:bg-secondary/80',
                      row.variant === 'muted'
                        && 'border border-border bg-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                      row.variant === 'dashed'
                        && 'border border-dashed border-border bg-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                    )}
                    onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
                    onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
                    onClick={() => openRaw(fact, undefined)}
                  >
                    {consultationSources(fact, caseId).length > 0 ? (
                      <span className="shrink-0 text-[11px] text-info">{zh ? '诊中' : 'Consultation'}</span>
                    ) : null}
                    {fact.subject !== 'self' ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {formatFactSubject(fact.subject, zh)}
                      </span>
                    ) : null}
                    <span>{formatVisitFactLabel(fact, zh)}</span>
                    {fact.status === 'unknown' && fact.unknownReason === 'declined' ? (
                      <span className="shrink-0 text-[11px] text-warning">{zh ? '暂不回答' : 'Declined'}</span>
                    ) : null}
                    {fact.revisions.length > 0 ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">{zh ? '已更正' : 'Revised'}</span>
                    ) : null}
                    {hasNonPatientSource ? (
                      <span className="shrink-0 text-[11px] text-info">{zh ? '含资料来源' : 'With record'}</span>
                    ) : null}
                  </Button>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    ) : null
  )

  const pendingClues = pendingDocumentClues(handoff, previsitQuery.data?.liveLinkedClueIds)
  if (!hasRenderableHandoff(handoff, pendingClues, supplements)) {
    if (factRows.length === 0) {
      return {
        kind: null,
        preloadDrawer,
        triggerMeta: null,
        renderDrawer: () => null,
        modals,
      }
    }
    const label = zh ? '诊中事实' : 'Consultation facts'
    return {
      kind: 'consultation-facts',
      preloadDrawer,
      triggerMeta: {
        key: 'consultation-facts',
        label,
        summary: factCountsSummary,
        badges: [],
        tone: 'default',
      },
      renderDrawer: onCollapse => (
        <section
          aria-label={label}
          className="overflow-hidden rounded-lg border border-border bg-card text-sm"
        >
          <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
            <MessageSquareTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>
            {factCountsSummary ? (
              <span className="text-xs text-muted-foreground tabular-nums">{factCountsSummary}</span>
            ) : null}
            {onCollapse === undefined ? null : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-expanded={true}
                className="ml-auto h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={onCollapse}
              >
                <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '收起' : 'Collapse'}</span>
              </Button>
            )}
          </header>
          {renderFactsList(false)}
        </section>
      ),
      modals,
    }
  }

  const degraded = isHandoffDegraded(handoff)
  const triggerBadges: PrevisitReferenceBadge[] = []
  if (handoff.priority) {
    triggerBadges.push({ text: zh ? '优先' : 'Priority', variant: 'warning' })
  }
  if (suspectedRisks.length > 0) {
    triggerBadges.push({ text: zh ? `疑似风险 ${suspectedRisks.length}` : `Risks ${suspectedRisks.length}`, variant: 'warning' })
  }
  if (degraded) {
    triggerBadges.push({ text: zh ? '未经整理' : 'Unorganized', variant: 'warning' })
  }
  if (unorganizedMessages.length > 0) {
    triggerBadges.push({ text: zh ? `未整理 ${unorganizedMessages.length}` : `Unorganized ${unorganizedMessages.length}`, variant: 'warning' })
  }
  if (supplements.length > 0) {
    triggerBadges.push({ text: zh ? `追加补充 ${supplements.length}` : `Supplements ${supplements.length}`, variant: 'info' })
  }
  if (handoff.simulation) {
    triggerBadges.push({ text: zh ? '模拟自述' : 'Simulated history', variant: 'info' })
  } else if (!handoff.reviewed) {
    triggerBadges.push({ text: zh ? '患者未核对' : 'Unreviewed', variant: 'warning' })
  }
  if (pendingDocuments.length > 0) {
    triggerBadges.push({
      text: zh
        ? (pendingDocuments.length === 1 ? '资料待核验' : `${pendingDocuments.length} 份待核验`)
        : `${pendingDocuments.length} pending`,
      variant: 'warning',
    })
  }

  const triggerSummary = degraded
    ? (handoff.messages.length > 0
      ? (zh ? `原话 ${handoff.messages.length} 条` : `${handoff.messages.length} messages`)
      : undefined)
    : factCountsSummary

  const label = zh ? '诊前交接' : 'Previsit handoff'

  return {
    kind: 'handoff',
    preloadDrawer,
    triggerMeta: {
      key: 'previsit-handoff',
      label,
      summary: triggerSummary,
      badges: triggerBadges,
      tone: handoff.priority || suspectedRisks.length > 0 || degraded || !handoff.reviewed || unorganizedMessages.length > 0
        ? 'warning'
        : 'default',
    },
    renderDrawer: onCollapse => (
      <LazyPrevisitHandoffDrawer
        activeBatch={activeBatch}
        activeDocuments={activeDocuments}
        anyImportedUnedited={anyImportedUnedited}
        canManuallyImport={canManuallyImport}
        canRevertImport={Boolean(activeBatch && editorBridge?.canImport && !recordSigned)}
        displayFacts={displayFacts}
        factsList={renderFactsList(true)}
        feedback={feedback}
        handoff={handoff}
        importPending={importPending}
        locale={locale}
        now={now}
        pendingClues={pendingClues}
        recordSigned={recordSigned}
        supplements={supplements}
        suspectedRisks={suspectedRisks}
        unorganizedMessages={unorganizedMessages}
        zh={zh}
        onCaptureRestoreTarget={setRestoreTarget}
        onCollapse={onCollapse}
        onOpenDocument={documentId => setDocWindow({ open: true, documentId })}
        onOpenImport={() => {
          setImportError(null)
          setImportDialogOpen(true)
        }}
        onOpenRaw={openRaw}
        onRevertImport={() => { void handleRevertImport() }}
      />
    ),
    modals,
  }
}

export function PrevisitHandoffPanel({
  completed = false,
  session,
  consultationTurns = [],
  caseId,
  zh,
  scope,
  patientId,
  canWrite,
}: {
  completed?: boolean
  session: SessionContext
  consultationTurns?: readonly PrevisitConsultationAnswer[] | undefined
  caseId: string
  zh: boolean
  scope: string
  patientId: string
  canWrite: boolean
}) {
  const memoryKey = `${scope}:${caseId}`
  const [expandedState, setExpandedState] = useState<{
    readonly memoryKey: string
    readonly expanded: boolean
  }>(() => ({
    memoryKey,
    expanded: expandedStateByCase.get(memoryKey) ?? false,
  }))
  const expanded = expandedState.memoryKey === memoryKey
    ? expandedState.expanded
    : (expandedStateByCase.get(memoryKey) ?? false)

  const state = usePrevisitReferenceState({
    config: { completed, session, consultationTurns, canWrite },
    caseId,
    patientId,
    scope,
    zh,
  })

  const setExpandedRemembered = (next: boolean) => {
    if (next) {
      expandedStateByCase.set(memoryKey, true)
    } else {
      expandedStateByCase.delete(memoryKey)
    }
    setExpandedState({ memoryKey, expanded: next })
  }

  if (state.kind === null || state.triggerMeta === null) {
    return <>{state.modals}</>
  }

  if (!expanded) {
    const { triggerMeta } = state
    const TriggerIcon = triggerMeta.key === 'consultation-facts' ? MessageSquareTextIcon : ClipboardListIcon
    return (
      <>
        <section
          aria-label={triggerMeta.label}
          data-handoff-collapsed="true"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={false}
            className={cn(
              'h-7 max-w-full gap-1.5 rounded-md border px-2.5 text-xs font-normal shadow-none',
              triggerMeta.summary !== undefined && 'min-w-0 shrink',
              triggerMeta.tone === 'warning'
                ? 'border-warning/45 bg-warning/5 text-foreground hover:bg-warning/10'
                : 'border-border/80 bg-card text-foreground hover:bg-muted/50',
            )}
            onClick={() => setExpandedRemembered(true)}
            onFocus={state.preloadDrawer}
            onPointerEnter={state.preloadDrawer}
          >
            <TriggerIcon
              aria-hidden="true"
              className={cn('size-3.5 shrink-0', triggerMeta.tone === 'warning' ? 'text-warning' : 'text-muted-foreground')}
            />
            <span className="shrink-0 font-medium text-foreground">{triggerMeta.label}</span>
            {triggerMeta.summary ? (
              <span className="min-w-0 truncate text-muted-foreground tabular-nums">{triggerMeta.summary}</span>
            ) : null}
            {triggerMeta.badges.map((badge, index) => (
              <Badge
                key={`${badge.text}-${index}`}
                variant={badge.variant}
                className="h-4 shrink-0 px-1.5 py-0 text-[10px] font-normal tabular-nums"
              >
                {badge.text}
              </Badge>
            ))}
            <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          </Button>
        </section>
        {state.modals}
      </>
    )
  }

  return (
    <>
      {state.renderDrawer(() => setExpandedRemembered(false))}
      {state.modals}
    </>
  )
}
