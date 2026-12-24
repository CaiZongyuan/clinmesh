import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardListIcon,
  FilePlus2Icon,
  FileTextIcon,
  MessageSquarePlusIcon,
  MessageSquareTextIcon,
  QuoteIcon,
  ShieldAlertIcon,
  Undo2Icon,
} from 'lucide-react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import type {
  PrevisitAcceptedUtterance,
  PrevisitHandoff,
  PrevisitSupplement,
  PrevisitSuspectedRisk,
} from '@clinmesh/contracts/previsit-task'
import { visitFactsSchema, type VisitFact } from '@clinmesh/contracts/visit-facts'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { apiGet } from '../../shell/api-client.ts'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { PrevisitImportDialog } from './previsit-import-dialog.tsx'
import {
  PREVISIT_FIELD_LABELS_EN,
  PREVISIT_FIELD_LABELS_ZH,
  buildPrevisitImportDrafts,
  getLatestActiveImportBatch,
  usePrevisitImportStore,
  type PrevisitImportableField,
} from './previsit-import-mapper.ts'
import {
  captureEditableFocusSnapshot,
  SourceWindow,
  type FocusRestoreSnapshot,
} from './source-window.tsx'
import {
  formatDocumentCategory,
  formatFactStatus,
  formatFactSubject,
  formatRespondent,
  formatShortDate,
  formatSupplementAuthor,
  formatSupplementSource,
  formatVisitFactLabel,
  groupFactsByStatus,
  hasRenderableHandoff,
  isHandoffDegraded,
  pendingDocumentClues,
  splitHighlightSegments,
  summarizeFirstLayerHighlights,
} from './previsit-handoff-format.ts'

const Documents = lazyWorkspace(() => import('./external-documents.tsx'), 'overlay')

// Remember standalone expanded preference per case across tab switches (default collapsed).
const expandedStateByCase = new Map<string, boolean>()

registerSignOutCleanup(() => {
  expandedStateByCase.clear()
})

function formatTimeRange(messages: PrevisitHandoff['messages'], zh: boolean, now: string | undefined): string | undefined {
  const first = messages[0]?.at
  const last = messages.at(-1)?.at
  if (!first) return undefined
  const locale = zh ? 'zh-CN' : 'en-US'
  const startText = formatClinicalTime(first, locale, now)
  if (!last || last === first) return startText
  const endText = formatClinicalTime(last, locale, now)
  return startText === endText ? startText : `${startText}–${endText}`
}

function fallbackDocumentTitle(mediaType: 'image/jpeg' | 'application/pdf' | 'application/json', zh: boolean): string {
  if (mediaType === 'application/json') return zh ? '外院检查文字报告' : 'External text report'
  if (mediaType === 'application/pdf') return zh ? '外院 PDF 资料' : 'External PDF document'
  return zh ? '外院图片资料' : 'External image document'
}

function HighlightedText({ text, quotes }: { text: string; quotes: readonly string[] }) {
  const segments = splitHighlightSegments(text, quotes)
  return (
    <>
      {segments.map((segment, index) => (
        segment.highlighted ? (
          <mark
            key={index}
            className="rounded-[2px] bg-warning/20 px-0.5 text-foreground"
          >
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        )
      ))}
    </>
  )
}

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
  readonly triggerMeta: PrevisitReferenceTriggerMeta | null
  readonly renderDrawer: (onCollapse: () => void) => ReactNode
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

function PrevisitRawDialog({
  answers,
  caseId,
  handoff,
  practitionerRoleId,
  recordSigned,
  selectedFact,
  selectedRisk,
  supplements,
  unorganizedMessages,
  zh,
  restoreTarget,
  close,
}: {
  caseId: string
  handoff: PrevisitHandoff | undefined
  answers: readonly PrevisitConsultationAnswer[]
  practitionerRoleId?: string | undefined
  recordSigned: boolean
  selectedFact?: VisitFact | undefined
  selectedRisk?: PrevisitSuspectedRisk | undefined
  supplements: readonly PrevisitSupplement[]
  unorganizedMessages: readonly PrevisitAcceptedUtterance[]
  zh: boolean
  restoreTarget?: FocusRestoreSnapshot | undefined
  close: () => void
}) {
  const now = useClinicalNow()
  const locale = zh ? 'zh-CN' : 'en-US'
  const revisionVersions = selectedFact
    ? [...new Set(selectedFact.revisions.map(rev => rev.previousVersion))]
    : []

  const previousSnapshots = useQueries({
    queries: revisionVersions.map(version => ({
      queryKey: ['visit-facts-version', caseId, version],
      retry: false,
      staleTime: Infinity,
      queryFn: ({ signal }: { signal: AbortSignal }) => apiGet(
        `/api/clinical-evidence/cases/${encodeURIComponent(caseId)}/visit-facts?version=${version}`,
        visitFactsSchema,
        signal,
        { practitionerRoleId },
      ),
    })),
  })

  const previousFactByVersion = new Map<number, VisitFact>()
  if (selectedFact) {
    revisionVersions.forEach((version, index) => {
      const data = previousSnapshots[index]?.data
      const prior = data?.facts.find(item => item.factId === selectedFact.factId)
      if (prior) previousFactByVersion.set(version, prior)
    })
  }

  const inConsultation = selectedFact && consultationSources(selectedFact, caseId).length > 0
  const timeRange = handoff && !inConsultation && formatTimeRange(handoff.messages, zh, now)
  const speakerMeta = handoff && !inConsultation && formatRespondent(handoff, zh)
  const metaText = [speakerMeta, timeRange].filter(Boolean).join(' · ')

  const quotesForMessage = (sessionId: string, turn: number): string[] => {
    if (selectedRisk) {
      return selectedRisk.sessionId === sessionId && selectedRisk.turn === turn
        ? [selectedRisk.quote]
        : []
    }
    if (!selectedFact) {
      const quotes: string[] = []
      if (handoff?.priority) quotes.push(handoff.priority.quote)
      for (const risk of handoff?.suspectedRisks ?? []) {
        if (risk.sessionId === sessionId && risk.turn === turn) quotes.push(risk.quote)
      }
      return quotes
    }
    const matching: string[] = []
    for (const source of selectedFact.sources) {
      if (source.kind === 'patient' && source.sessionId === sessionId && source.turn === turn) {
        matching.push(source.quote)
      }
    }
    for (const revision of selectedFact.revisions) {
      if (revision.source.kind === 'patient' && revision.source.sessionId === sessionId && revision.source.turn === turn) {
        matching.push(revision.source.quote)
      }
    }
    return matching
  }

  const nonPatientSources = selectedFact
    ? selectedFact.sources.filter(source => source.kind !== 'patient')
    : []

  return (
    <SourceWindow
      title={inConsultation ? (zh ? '诊中原话' : 'Consultation transcript') : (zh ? '预问诊原话' : 'Previsit transcript')}
      meta={metaText ? <span className="text-xs font-normal text-muted-foreground tabular-nums">{metaText}</span> : null}
      zh={zh}
      restoreTarget={restoreTarget}
      close={close}
    >
      <div className="divide-y divide-border/70 px-4 py-2 text-sm">
        {selectedRisk ? (
          <div className="space-y-1.5 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                {zh ? '疑似风险线索' : 'Suspected risk cue'}
              </Badge>
              <span className="font-medium text-foreground">{selectedRisk.label}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatClinicalTime(selectedRisk.at, locale, now)}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {zh
                ? '仅医生端展示 · 患者原话线索，不改变队列顺序，不输出诊断或治疗建议'
                : 'Doctor-only view · raw patient utterance, does not alter queue order or suggest diagnosis/treatment'}
            </p>
          </div>
        ) : null}

        {selectedFact ? (
          <div className="space-y-2 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedFact.subject !== 'self' ? (
                <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
                  {formatFactSubject(selectedFact.subject, zh)}
                </Badge>
              ) : null}
              <span className="font-medium text-foreground">{formatVisitFactLabel(selectedFact, zh)}</span>
              <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">
                {formatFactStatus(selectedFact.status, zh, selectedFact.unknownReason)}
              </Badge>
              <Badge
                variant={recordSigned ? 'success' : 'secondary'}
                className="px-1.5 py-0 text-[11px] font-normal"
              >
                {recordSigned
                  ? (zh ? '医生已核验并签署' : 'Doctor verified & signed')
                  : (zh ? '患者自述 · 待医生核对' : 'Self-reported · pending review')}
              </Badge>
            </div>

            {selectedFact.revisions.length > 0 ? (
              <div className="space-y-1 rounded-md border border-border/80 bg-muted/40 px-3 py-2 text-xs">
                <p className="font-medium text-foreground">{zh ? '更正记录' : 'Corrections'}</p>
                {selectedFact.revisions.map((revision, index) => {
                  const prior = previousFactByVersion.get(revision.previousVersion)
                  const priorSummary = prior
                    ? `${prior.subject !== 'self' ? `${formatFactSubject(prior.subject, zh)} · ` : ''}${formatVisitFactLabel(prior, zh)}（${formatFactStatus(prior.status, zh, prior.unknownReason)}）`
                    : undefined
                  const turnText = revision.source.kind === 'patient'
                    ? (zh ? `第 ${revision.source.turn} 轮更正` : `Turn ${revision.source.turn}`)
                    : (zh ? '来源更正' : 'Source revision')
                  return (
                    <div key={`${revision.previousVersion}-${revision.version}-${index}`} className="space-y-0.5 text-muted-foreground">
                      <p>
                        <span className="text-foreground">{turnText}</span>
                        <span> · v{revision.previousVersion} → v{revision.version}</span>
                        {priorSummary ? (
                          <span> · {zh ? `原记录：${priorSummary}` : `Was: ${priorSummary}`}</span>
                        ) : null}
                      </p>
                      <p className="text-foreground">“{revision.source.quote}”</p>
                    </div>
                  )
                })}
              </div>
            ) : null}

            {nonPatientSources.length > 0 ? (
              <div className="space-y-1 rounded-md border border-border/80 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                {nonPatientSources.map((source, index) => (
                  <p key={index}>
                    {source.kind === 'document'
                      ? (zh ? `外院资料第 ${source.version} 版` : `External document v${source.version}`)
                      : (zh ? `院内记录 v${source.version}` : `Hospital record v${source.version}`)}
                    ：{source.quote}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {inConsultation ? answers.map(answer => {
          const quotes = quotesForMessage(caseId, answer.sequence)
          if (!quotes.length) return null
          return (
            <p key={answer.sequence} className="space-x-2 py-2">
              <span className="text-xs text-muted-foreground">{zh ? `诊中第 ${answer.sequence} 轮` : `Consultation turn ${answer.sequence}`}</span>
              <HighlightedText text={answer.messageText} quotes={quotes} />
            </p>
          )
        }) : !handoff?.messages.length ? (
          <p className="py-4 text-xs text-muted-foreground">
            {zh ? '暂无患者原话记录' : 'No raw utterances recorded'}
          </p>
        ) : (
          handoff.messages.map(message => (
            <div
              key={`${message.sessionId}-${message.turn}`}
              className="grid grid-cols-[fit-content(40%)_1fr] gap-2.5 py-2 text-[13.5px] leading-relaxed"
            >
              <span className="pt-0.5 text-xs tabular-nums text-muted-foreground">
                {formatClinicalTime(message.at, locale, now)}
              </span>
              <span className="min-w-0 wrap-anywhere text-foreground">
                <HighlightedText
                  text={message.text}
                  quotes={quotesForMessage(message.sessionId, message.turn)}
                />
              </span>
            </div>
          ))
        )}

        {!inConsultation && unorganizedMessages.length > 0 ? (
          <div className="space-y-1.5 py-2.5">
            <p className="text-xs font-medium text-warning">
              {zh ? '接诊时未整理原话' : 'Unorganized utterances at reception'}
            </p>
            {unorganizedMessages.map(item => (
              <div
                key={item.utteranceId}
                className="grid grid-cols-[fit-content(40%)_1fr] gap-2.5 text-[13px] leading-relaxed"
              >
                <span className="pt-0.5 text-xs tabular-nums text-muted-foreground">
                  {formatClinicalTime(item.at, locale, now)}
                </span>
                <span className="min-w-0 wrap-anywhere text-foreground">{item.text}</span>
              </div>
            ))}
          </div>
        ) : null}

        {!inConsultation && supplements.length > 0 ? (
          <div className="space-y-1.5 py-2.5">
            <p className="text-xs font-medium text-info">
              {zh ? '交接后追加陈述' : 'Post-handoff supplements'}
            </p>
            {supplements.map(item => (
              <div key={item.supplementId} className="space-y-0.5 text-[13px] leading-relaxed">
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                    {formatSupplementAuthor(item.author, zh)}
                  </Badge>
                  <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                    {formatSupplementSource(item.source, zh)}
                  </Badge>
                  <span className="tabular-nums">{formatClinicalTime(item.at, locale, now)}</span>
                </div>
                <p className="wrap-anywhere text-foreground">{item.text}</p>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </SourceWindow>
  )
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
  const fieldLabels = zh ? PREVISIT_FIELD_LABELS_ZH : PREVISIT_FIELD_LABELS_EN
  const autoPromptKey = `${workspaceId}:${epoch}:${scenarioRunId ?? ''}:${actorId}:${caseId}`
  const changesetContext = useOutpatientChangeset()

  const editorBridge = usePrevisitImportStore(state => state.bridges[caseId])
  const batchesForCase = usePrevisitImportStore(state => state.batchesByCase[caseId])
  const feedback = usePrevisitImportStore(state => state.feedbackByCase[caseId])
  const hasAutoPrompted = usePrevisitImportStore(state => Boolean(state.autoPrompted[autoPromptKey]))
  const markAutoPrompted = usePrevisitImportStore(state => state.markAutoPrompted)
  const activeBatch = getLatestActiveImportBatch(batchesForCase)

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
        <PrevisitRawDialog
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
      {editorBridge && importableDrafts.length > 0 ? (
        <PrevisitImportDialog
          open={importDialogOpen}
          onOpenChange={nextOpen => {
            if (!nextOpen) markAutoPrompted(autoPromptKey)
            setImportDialogOpen(nextOpen)
          }}
          drafts={importableDrafts}
          fieldStates={editorBridge.fieldStates}
          reviewedByPatient={Boolean(handoff?.reviewed)}
          pending={importPending}
          error={importError}
          zh={zh}
          onConfirm={fields => { void handleConfirmImport(fields) }}
        />
      ) : null}
    </>
  )

  if (!enabled) {
    return {
      kind: null,
      triggerMeta: null,
      renderDrawer: () => null,
      modals,
    }
  }

  if (previsitQuery.isError) {
    const label = zh ? '诊前交接' : 'Previsit handoff'
    return {
      kind: 'error',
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
        triggerMeta: null,
        renderDrawer: () => null,
        modals,
      }
    }
    const label = zh ? '诊中事实' : 'Consultation facts'
    return {
      kind: 'consultation-facts',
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
          </header>
          {renderFactsList(false)}
        </section>
      ),
      modals,
    }
  }

  const degraded = isHandoffDegraded(handoff)
  const handedTime = (zh ? '交接 ' : 'Handoff ') + formatClinicalTime(handoff.handedAt, locale, now)
  const respondent = formatRespondent(handoff, zh)
  const highlights = degraded ? null : summarizeFirstLayerHighlights(displayFacts, handoff, zh)
  const methodLabel = handoff.method === 'reception'
    ? (zh ? '接诊时交出' : 'Handed off at consultation')
    : (zh ? '患者提交' : 'Submitted by patient')

  const priority = handoff.priority ? (
    <div className="flex items-baseline gap-2 px-3.5 pt-2.5 pb-0.5 text-[13.5px]">
      <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 translate-y-0.5 text-warning" />
      <strong className="shrink-0 font-semibold text-warning">{zh ? '优先' : 'Priority'}</strong>
      <span className="min-w-0 wrap-anywhere text-foreground">
        <span className="tabular-nums">{formatClinicalTime(handoff.priority.at, locale, now)}</span>
        {zh
          ? ` 自述“${handoff.priority.quote}”，已请其告知现场工作人员`
          : ` reported "${handoff.priority.quote}"; advised to alert onsite staff`}
      </span>
    </div>
  ) : null

  const suspectedRisksSection = suspectedRisks.length > 0 ? (
    <div
      data-handoff-section="suspected-risks"
      className="mx-3.5 my-2 space-y-1.5 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
          {zh ? '疑似风险线索' : 'Suspected risk cue'}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {zh
            ? '仅医生端展示 · 患者原话，不改变队列，不输出诊断或治疗建议'
            : 'Doctor-only · raw patient words, does not alter queue or propose diagnosis/treatment'}
        </span>
      </div>
      <ul className="space-y-1">
        {suspectedRisks.map((risk, index) => (
          <li
            key={`${risk.sessionId}-${risk.turn}-${index}`}
            className="flex flex-wrap items-baseline justify-between gap-2 text-foreground"
          >
            <div className="min-w-0 flex-1 wrap-anywhere">
              <span className="font-medium text-warning">{risk.label}</span>
              <span className="mx-1.5 text-xs tabular-nums text-muted-foreground">
                {formatClinicalTime(risk.at, locale, now)}
              </span>
              <span>“{risk.quote}”</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 shrink-0 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info"
              onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
              onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
              onClick={() => openRaw(undefined, risk)}
            >
              {zh ? '查看原话' : 'View quote'}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  ) : null

  const importFeedbackBanner = feedback ? (
    <div
      role="status"
      data-handoff-import-feedback={feedback.kind}
      className="mx-3.5 my-1.5 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-foreground"
    >
      {feedback.kind === 'imported' ? (
        <>
          <span>
            {zh ? '已导入病历草稿：' : 'Imported into draft: '}
            <strong>{(feedback.importedFields ?? []).map(f => fieldLabels[f]).join(zh ? '、' : ', ')}</strong>
          </span>
          {(feedback.skippedFields?.length ?? 0) > 0 ? (
            <span className="text-muted-foreground">
              {zh ? '已保护跳过：' : 'Protected & skipped: '}
              {feedback.skippedFields!.map(f => fieldLabels[f]).join(zh ? '、' : ', ')}
            </span>
          ) : null}
        </>
      ) : (
        <>
          <span>
            {(feedback.revertedFields?.length ?? 0) > 0
              ? (zh
                  ? `已撤回：${feedback.revertedFields!.map(f => fieldLabels[f]).join('、')}`
                  : `Reverted: ${feedback.revertedFields!.map(f => fieldLabels[f]).join(', ')}`)
              : (zh ? '未撤回任何字段' : 'No fields reverted')}
          </span>
          {(feedback.preservedEditedFields?.length ?? 0) > 0 ? (
            <span className="text-warning">
              {zh ? '已保留医生手改：' : 'Preserved doctor edits: '}
              <strong>{feedback.preservedEditedFields!.map(f => fieldLabels[f]).join(zh ? '、' : ', ')}</strong>
            </span>
          ) : null}
        </>
      )}
    </div>
  ) : null

  const unorganizedSection = unorganizedMessages.length > 0 ? (
    <div
      data-handoff-section="unorganized-messages"
      className="border-t border-border/70 bg-warning/5 px-3.5 py-2 text-[13px]"
    >
      <div className="mb-1 flex flex-wrap items-center gap-1.5">
        <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
          {zh ? '接诊时未整理原话' : 'Unorganized at reception'}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {zh ? '接诊抢先冻结，以下原话未写入结构化事实' : 'Frozen at reception before organization'}
        </span>
      </div>
      <ul className="space-y-1">
        {unorganizedMessages.map(item => (
          <li key={item.utteranceId} className="grid grid-cols-[fit-content(40%)_1fr] gap-2 leading-relaxed">
            <span className="text-xs tabular-nums text-muted-foreground">
              {formatClinicalTime(item.at, locale, now)}
              {zh ? ` · 第 ${item.turn} 轮` : ` · T${item.turn}`}
            </span>
            <span className="min-w-0 wrap-anywhere text-foreground">{item.text}</span>
          </li>
        ))}
      </ul>
    </div>
  ) : null

  const supplementsSection = supplements.length > 0 ? (
    <div
      data-handoff-section="post-handoff-supplements"
      className="border-t border-info/30 bg-info/5 px-3.5 py-2 text-[13px]"
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        <MessageSquarePlusIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
        <span className="text-xs font-semibold text-foreground">
          {zh ? '交接后追加陈述' : 'Post-handoff supplements'}
        </span>
        <span className="text-xs text-muted-foreground">
          {zh ? '与原交接明确区分，不自动改写已导入病历' : 'Separate from original handoff'}
        </span>
      </div>
      <ul className="space-y-1.5">
        {supplements.map(item => (
          <li key={item.supplementId} className="rounded-md border border-border/70 bg-background px-2.5 py-1.5">
            <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                {formatSupplementAuthor(item.author, zh)}
              </Badge>
              <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                {formatSupplementSource(item.source, zh)}
              </Badge>
              <span className="tabular-nums">{formatClinicalTime(item.at, locale, now)}</span>
            </div>
            <p className="wrap-anywhere text-foreground">{item.text}</p>
          </li>
        ))}
      </ul>
    </div>
  ) : null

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
  if (!handoff.reviewed) {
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

  const attachmentsStrip = (activeDocuments.length > 0 || pendingClues.length > 0) ? (
    <div className="divide-y divide-border/70 border-t border-border/70">
      {activeDocuments.map(doc => {
        const title = doc.title ?? doc.recognition?.name ?? fallbackDocumentTitle(doc.mediaType, zh)
        const institution = doc.institution ?? doc.recognition?.source
        const shortDate = formatShortDate(doc.date ?? doc.recognition?.date)
        const label = [title, institution, shortDate].filter(Boolean).join(' · ')
        const adopted = (doc.accepted?.length ?? 0) > 0
        const categoryLabel = formatDocumentCategory(doc.recognition?.category, doc.recognition?.reportKind, zh)
        const effectiveDuplicate = doc.duplicateOf ?? doc.recognition?.duplicateOf
        const reportItems = doc.recognition?.reportItems ?? []
        const medications = doc.recognition?.medications ?? []
        return (
          <div
            key={`${doc.documentId}:${doc.version}`}
            className="space-y-1.5 px-3 py-2 text-[13px]"
          >
            <div className="flex flex-wrap items-center gap-2">
              <FileTextIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 text-foreground">{label}</span>
              {categoryLabel ? (
                <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">
                  {categoryLabel}
                </Badge>
              ) : null}
              {effectiveDuplicate ? (
                <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? `疑似重复 · ${effectiveDuplicate.slice(0, 8)}` : `Duplicate · ${effectiveDuplicate.slice(0, 8)}`}
                </Badge>
              ) : null}
              {!doc.available ? (
                <Badge variant="destructive" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? '原件已过期' : 'Expired'}
                </Badge>
              ) : adopted ? (
                <Badge variant="success" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? '已采信' : 'Adopted'}
                </Badge>
              ) : (
                <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? '待核验' : 'Pending verification'}
                </Badge>
              )}
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="ml-auto h-6.5 px-2.5 text-xs"
                onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
                onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
                onClick={() => setDocWindow({ open: true, documentId: doc.documentId })}
              >
                {zh ? '核验' : 'Verify'}
              </Button>
            </div>

            {doc.recognition?.summary ? (
              <p className="pl-6 text-xs text-muted-foreground wrap-anywhere">
                <span className="font-medium text-foreground">{zh ? '识别摘要（待核对原件）：' : 'Recognized summary (unverified): '}</span>
                {doc.recognition.summary}
              </p>
            ) : null}

            {reportItems.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pl-6 text-xs">
                {reportItems.map((item, idx) => (
                  <span
                    key={`${doc.documentId}-item-${idx}`}
                    className={cn(
                      'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 tabular-nums',
                      item.status === 'high' || item.status === 'low' || item.status === 'marked' || item.status === 'conflict'
                        ? 'border-warning/40 bg-warning/10 text-foreground'
                        : 'border-border bg-muted/30 text-muted-foreground',
                    )}
                  >
                    <span>{item.name}</span>
                    <strong className="font-medium text-foreground">
                      {item.value}{item.unit ? ` ${item.unit}` : ''}
                    </strong>
                    {item.flag ? <span className="text-warning">{item.flag}</span> : null}
                  </span>
                ))}
              </div>
            ) : null}

            {medications.length > 0 ? (
              <div className="pl-6 text-xs text-muted-foreground wrap-anywhere">
                <span className="font-medium text-foreground">
                  {zh ? '识别药盒（未核实，不自动入用药史）：' : 'Recognized medication box (unverified): '}
                </span>
                {medications.map(med => (
                  [med.name, med.specification].filter(Boolean).join(' ')
                )).join(zh ? '；' : '; ')}
              </div>
            ) : null}

            {adopted && doc.accepted?.length ? (
              <p className="pl-6 text-xs text-success wrap-anywhere">
                {zh ? '已采信依据：' : 'Adopted facts: '}
                {doc.accepted.map(entry => entry.description).join(zh ? '；' : '; ')}
              </p>
            ) : null}
          </div>
        )
      })}
      {pendingClues.map((clue, index) => (
        <div
          key={`${clue.title}-${index}`}
          className="flex flex-wrap items-center gap-2.5 px-3 py-2 text-[13px]"
        >
          <FileTextIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 text-foreground">{clue.title}</span>
          <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
            {zh ? '未上传' : 'Not uploaded'}
          </Badge>
        </div>
      ))}
    </div>
  ) : null

  const recordStatusBadge = recordSigned ? (
    <Badge
      variant="success"
      data-handoff-record-status="doctor-verified-signed"
      className="shrink-0 px-1.5 py-0 text-[11px] font-normal"
    >
      {zh ? '医生已核验并签署' : 'Doctor verified & signed'}
    </Badge>
  ) : activeBatch ? (
    <Badge
      variant={anyImportedUnedited ? 'info' : 'secondary'}
      data-handoff-record-status={anyImportedUnedited ? 'self-reported-imported' : 'doctor-edited'}
      className="shrink-0 px-1.5 py-0 text-[11px] font-normal"
    >
      {anyImportedUnedited
        ? (zh ? '患者自述导入（待核对）' : 'Self-reported import (pending review)')
        : (zh ? '导入后医生已修改' : 'Edited by doctor after import')}
    </Badge>
  ) : null

  const label = zh ? '诊前交接' : 'Previsit handoff'

  return {
    kind: 'handoff',
    triggerMeta: {
      key: 'previsit-handoff',
      label,
      summary: triggerSummary,
      badges: triggerBadges,
      tone: handoff.priority || suspectedRisks.length > 0 || degraded || !handoff.reviewed || unorganizedMessages.length > 0
        ? 'warning'
        : 'default',
    },
    renderDrawer: onCollapse => {
      if (degraded) {
        return (
          <section
            aria-label={label}
            data-handoff-collapsed="false"
            data-handoff-mode="degraded"
            className="overflow-hidden rounded-lg border border-border bg-card"
          >
            <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
              <ClipboardListIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
              <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>
              <span className="text-xs text-muted-foreground tabular-nums">
                {handedTime} {methodLabel}
              </span>
              {!handoff.reviewed ? (
                <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? '患者未核对' : 'Unreviewed'}
                </Badge>
              ) : null}
              {respondent ? (
                <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
                  {respondent}
                </Badge>
              ) : null}
              {recordStatusBadge}
              <div className="ml-auto flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-expanded={true}
                  className="h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
                  onClick={onCollapse}
                >
                  <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '收起' : 'Collapse'}</span>
                </Button>
              </div>
            </header>

            {priority}
            {suspectedRisksSection}
            <div className="flex items-center gap-2 bg-warning/10 px-3 py-2 text-[13px] text-warning">
              <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
              <span>{zh ? '本次预问诊未经智能整理，以下为患者原话' : 'Not organized by AI. Raw patient messages below.'}</span>
            </div>

            <div className="divide-y divide-border/70 px-3.5 py-1.5">
              {handoff.messages.map(message => (
                <div
                  key={`${message.sessionId}-${message.turn}`}
                  className="grid grid-cols-[fit-content(40%)_1fr] gap-2.5 py-1.5 text-[13.5px] leading-relaxed"
                >
                  <span className="pt-0.5 text-xs tabular-nums text-muted-foreground">
                    {formatClinicalTime(message.at, locale, now)}
                  </span>
                  <span className="min-w-0 wrap-anywhere text-foreground">{message.text}</span>
                </div>
              ))}
            </div>

            {unorganizedSection}
            {supplementsSection}
            {renderFactsList(true)}
            {attachmentsStrip}
          </section>
        )
      }

      return (
        <section
          aria-label={label}
          data-handoff-collapsed="false"
          data-handoff-mode="structured"
          className="overflow-hidden rounded-lg border border-border bg-card"
        >
          <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
            <ClipboardListIcon
              aria-hidden="true"
              className={cn('size-3.5 shrink-0', handoff.priority || suspectedRisks.length > 0 ? 'text-warning' : 'text-muted-foreground')}
            />
            <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>
            <span className="text-xs text-muted-foreground tabular-nums">
              {handedTime} {methodLabel}
            </span>
            {handoff.reviewed ? (
              <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
                {zh ? '患者已核对' : 'Reviewed'}
              </Badge>
            ) : (
              <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                {zh ? '患者未核对' : 'Unreviewed'}
              </Badge>
            )}
            {respondent ? (
              <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
                {respondent}
              </Badge>
            ) : null}
            {recordStatusBadge}
            <div className="ml-auto flex flex-wrap items-center gap-1">
              {canManuallyImport ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-6 gap-1 px-2 text-xs"
                  onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
                  onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
                  onClick={() => {
                    setImportError(null)
                    setImportDialogOpen(true)
                  }}
                >
                  <FilePlus2Icon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '核对并导入病历' : 'Review & import'}</span>
                </Button>
              ) : null}
              {activeBatch && editorBridge?.canImport && !recordSigned ? (
                <Button
                  agentResponsibility
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={importPending}
                  className="h-6 gap-1 px-2 text-xs"
                  onClick={() => { void handleRevertImport() }}
                >
                  <Undo2Icon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '撤回导入' : 'Undo import'}</span>
                </Button>
              ) : null}
              {handoff.messages.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="h-6 gap-1 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info"
                  onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
                  onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
                  onClick={() => openRaw(undefined, undefined)}
                >
                  <QuoteIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '原话' : 'Quotes'}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-expanded={true}
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={onCollapse}
              >
                <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '收起' : 'Collapse'}</span>
              </Button>
            </div>
          </header>

          {priority}
          {suspectedRisksSection}
          {importFeedbackBanner}

          {handoff.departmentMismatch ? (
            <div className="flex items-baseline gap-2 px-3.5 pt-1.5 text-[13px] text-warning">
              <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 translate-y-0.5" />
              <span>{handoff.departmentMismatch}</span>
            </div>
          ) : null}

          <p className="px-3.5 pt-2.5 pb-1 text-sm leading-relaxed text-foreground wrap-anywhere">
            {zh ? '主诉：' : 'Chief complaint: '}{handoff.chiefComplaint ?? (zh ? '未整理' : 'Not summarized')}
          </p>
          {handoff.summary && handoff.summary !== handoff.chiefComplaint ? (
            <p className="px-3.5 pb-1 text-[13.5px] wrap-anywhere">{handoff.summary}</p>
          ) : null}

          {highlights && (highlights.keyHistoryMedAllergy.length > 0 || highlights.pendingVerificationItems.length > 0) ? (
            <div className="space-y-1 px-3.5 pb-1.5 text-xs text-muted-foreground">
              {highlights.keyHistoryMedAllergy.length > 0 ? (
                <p className="wrap-anywhere">
                  <span className="font-medium text-foreground">{zh ? '重要病史/用药/过敏：' : 'Key history/meds/allergies: '}</span>
                  {highlights.keyHistoryMedAllergy.join(zh ? '；' : '; ')}
                </p>
              ) : null}
              {highlights.pendingVerificationItems.length > 0 ? (
                <p className="wrap-anywhere">
                  <span className="font-medium text-foreground">{zh ? '待核实项：' : 'Pending verification: '}</span>
                  {highlights.pendingVerificationItems.join(zh ? '；' : '; ')}
                </p>
              ) : null}
            </div>
          ) : null}

          {handoff.questions.length > 0 ? (
            <div className="px-3.5 pb-2.5 text-[13.5px] text-muted-foreground wrap-anywhere">
              <span>{zh ? '想问医生：' : 'Questions for doctor: '}</span>
              <span className="font-medium text-foreground">{handoff.questions.join(zh ? '；' : '; ')}</span>
            </div>
          ) : null}

          {renderFactsList(true)}
          {unorganizedSection}
          {supplementsSection}
          {attachmentsStrip}
        </section>
      )
    },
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
