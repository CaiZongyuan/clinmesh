import { useState } from 'react'
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardListIcon,
  FileTextIcon,
  QuoteIcon,
} from 'lucide-react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'
import { visitFactsSchema, type VisitFact } from '@clinmesh/contracts/visit-facts'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { apiGet } from '../../shell/api-client.ts'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import {
  captureEditableFocusSnapshot,
  SourceWindow,
  type FocusRestoreSnapshot,
} from './source-window.tsx'
import {
  formatRespondent,
  formatFactStatus,
  formatFactSubject,
  formatShortDate,
  formatVisitFactLabel,
  groupFactsByStatus,
  hasRenderableHandoff,
  pendingDocumentClues,
  splitHighlightSegments,
} from './previsit-handoff-format.ts'

const Documents = lazyWorkspace(() => import('./external-documents.tsx'), 'overlay')

// Remember collapsed preference per case across tab switches.
const collapsedStateByCase = new Map<string, boolean>()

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

type Answer = Pick<NonNullable<DoctorCaseDetail['consultation']>['turns'][number],
  'sequence' | 'messageText' | 'speaker' | 'kind' | 'source'>

function consultationSources(fact: VisitFact, caseId: string) {
  return fact.sources.filter(source => source.kind === 'patient' && source.sessionId === caseId)
}

function PrevisitRawDialog({
  answers,
  caseId,
  handoff,
  practitionerRoleId,
  selectedFact,
  zh,
  restoreTarget,
  close,
}: {
  caseId: string
  handoff: PrevisitHandoff | undefined
  answers: readonly Answer[]
  practitionerRoleId?: string | undefined
  selectedFact?: VisitFact | undefined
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
    if (!selectedFact) {
      return handoff?.priority ? [handoff.priority.quote] : []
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
                {formatFactStatus(selectedFact.status, zh)}
              </Badge>
            </div>

            {selectedFact.revisions.length > 0 ? (
              <div className="space-y-1 rounded-md border border-border/80 bg-muted/40 px-3 py-2 text-xs">
                <p className="font-medium text-foreground">{zh ? '更正记录' : 'Corrections'}</p>
                {selectedFact.revisions.map((revision, index) => {
                  const prior = previousFactByVersion.get(revision.previousVersion)
                  const priorSummary = prior
                    ? `${prior.subject !== 'self' ? `${formatFactSubject(prior.subject, zh)} · ` : ''}${formatVisitFactLabel(prior, zh)}（${formatFactStatus(prior.status, zh)}）`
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
      </div>
    </SourceWindow>
  )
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
  consultationTurns?: readonly Answer[] | undefined
  caseId: string
  zh: boolean
  scope: string
  patientId: string
  canWrite: boolean
}) {
  const { workspaceId, epoch, actorId, practitionerRoleId, scenarioRunId } = session.actor
  const now = useClinicalNow()
  const locale = zh ? 'zh-CN' : 'en-US'
  const memoryKey = `${scope}:${caseId}`

  const [collapsed, setCollapsed] = useState<boolean>(() => collapsedStateByCase.get(memoryKey) ?? false)
  const [rawView, setRawView] = useState<{ open: boolean; fact?: VisitFact | undefined }>({ open: false })
  const [docWindow, setDocWindow] = useState<{ open: boolean; documentId?: string | undefined }>({ open: false })
  const [restoreTarget, setRestoreTarget] = useState<FocusRestoreSnapshot | undefined>(undefined)

  const previsitQuery = useQuery({
    queryKey: ['previsit', workspaceId, epoch, scenarioRunId, actorId, practitionerRoleId, caseId],
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/previsit`,
      previsitSummarySchema,
      signal,
      { practitionerRoleId },
    ),
    retry: false,
    refetchInterval: query => !completed && query.state.data?.handoff?.visitFacts.clues.length ? 15000 : false,
  })

  const answers = consultationTurns.filter(turn => turn.kind === 'text' && turn.speaker === 'patient' && turn.source !== 'persona-opening')
  const currentFacts = useQuery({
    queryKey: ['visit-facts', scope, caseId, answers.at(-1)?.sequence],
    enabled: canWrite && answers.length > 0,
    retry: false,
    refetchInterval: 5000,
    queryFn: ({ signal }) => apiGet(
      `/api/clinical-evidence/cases/${encodeURIComponent(caseId)}/visit-facts`, visitFactsSchema, signal, { practitionerRoleId },
    ),
  })

  const documentsQuery = useQuery({
    enabled: !completed,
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

  const toggleCollapsed = () => {
    setCollapsed(prev => {
      const next = !prev
      collapsedStateByCase.set(memoryKey, next)
      return next
    })
  }

  const openRaw = (fact?: VisitFact) => {
    setRawView({ open: true, fact })
  }

  const handoff = previsitQuery.data?.handoff
  const activeDocuments = (documentsQuery.data?.documents ?? []).filter(doc => !doc.hasSupplement)
  const pendingDocuments = activeDocuments.filter(doc => doc.available && !(doc.accepted && doc.accepted.length > 0))

  if (previsitQuery.isError) {
    return (
      <section
        aria-label={zh ? '诊前交接' : 'Previsit handoff'}
        className="mb-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-warning"
      >
        <p role="status">{zh ? '诊前交接暂不可用，请当面核对。' : 'Previsit handoff unavailable. Verify in person.'}</p>
      </section>
    )
  }

  const live = currentFacts.data?.facts
  const consultationFacts = live?.filter(fact => consultationSources(fact, caseId).length > 0) ?? []
  const grouped = groupFactsByStatus(handoff?.organized ? live ?? handoff.visitFacts.facts : consultationFacts)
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

  const factsList = factRows.length > 0 ? (
    <div className="border-t border-border/70 px-3.5 py-2">
      {factRows.map(row => (
        <div
          key={row.key}
          className="grid grid-cols-[52px_1fr] items-baseline gap-2.5 py-1"
        >
          <span className="text-[12.5px] text-muted-foreground">{row.label}</span>
          <div className="flex flex-wrap gap-1.5">
            {row.items.map(fact => (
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
                onClick={() => openRaw(fact)}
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
              </Button>
            ))}
          </div>
        </div>
      ))}
    </div>
  ) : null
  const modals = (
    <>
      {rawView.open ? (
        <PrevisitRawDialog
          caseId={caseId}
          handoff={handoff}
          answers={answers}
          practitionerRoleId={practitionerRoleId}
          selectedFact={rawView.fact}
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
    </>
  )

  const pendingClues = pendingDocumentClues(handoff, previsitQuery.data?.liveLinkedClueIds)
  if (!hasRenderableHandoff(handoff, pendingClues)) {
    if (!factsList) return null
    return (
      <>
        <section aria-label={zh ? '诊中事实' : 'Consultation facts'} className="mb-2 overflow-hidden rounded-lg border border-border bg-card">
          {factsList}
        </section>
        {modals}
      </>
    )
  }

  const degraded = !handoff.organized
  const handedTime = (zh ? '交接 ' : 'Handoff ') + formatClinicalTime(handoff.handedAt, locale, now)
  const respondent = formatRespondent(handoff, zh)

  const attachmentsStrip = (activeDocuments.length > 0 || pendingClues.length > 0) ? (
    <div className="divide-y divide-border/70 border-t border-border/70">
      {activeDocuments.map(doc => {
        const title = doc.title ?? fallbackDocumentTitle(doc.mediaType, zh)
        const shortDate = formatShortDate(doc.date)
        const label = [title, doc.institution, shortDate].filter(Boolean).join(' · ')
        const adopted = (doc.accepted?.length ?? 0) > 0
        return (
          <div
            key={`${doc.documentId}:${doc.version}`}
            className="flex flex-wrap items-center gap-2.5 px-3 py-2 text-[13px]"
          >
            <FileTextIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 text-foreground">{label}</span>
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

  if (collapsed) {
    const summaryCounts = degraded
      ? (zh ? `未经智能整理 · 原话 ${handoff.messages.length} 条` : `Unorganized · ${handoff.messages.length} messages`)
      : [
          grouped.present.length > 0 ? (zh ? `存在 ${grouped.present.length}` : `Present ${grouped.present.length}`) : undefined,
          grouped.absent.length > 0 ? (zh ? `否认 ${grouped.absent.length}` : `Denied ${grouped.absent.length}`) : undefined,
          grouped.unknown.length > 0 ? (zh ? `不详 ${grouped.unknown.length}` : `Unknown ${grouped.unknown.length}`) : undefined,
          grouped.notAsked.length > 0 ? (zh ? `未问及 ${grouped.notAsked.length}` : `Not asked ${grouped.notAsked.length}`) : undefined,
        ].filter(Boolean).join(' · ')

    return (
      <>
        <section aria-label={zh ? '诊前交接' : 'Previsit handoff'} className="mb-2" data-handoff-collapsed="true">
          <Button
            type="button"
            variant="outline"
            aria-expanded={false}
            className="flex h-10 w-full items-center justify-start gap-2.5 rounded-lg border border-border bg-card px-3 text-[13px] font-normal text-foreground hover:bg-muted/40"
            onClick={toggleCollapsed}
          >
            <ClipboardListIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <span className="shrink-0 font-semibold text-foreground">{zh ? '诊前交接' : 'Previsit handoff'}</span>
            <span className="min-w-0 truncate text-muted-foreground tabular-nums">
              {[handedTime, summaryCounts].filter(Boolean).join(' · ')}
            </span>
            {handoff.priority ? (
              <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-[11px] font-normal">
                {zh ? '优先' : 'Priority'}
              </Badge>
            ) : null}
            {!handoff.reviewed ? (
              <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-[11px] font-normal">
                {zh ? '患者未核对' : 'Unreviewed'}
              </Badge>
            ) : null}
            {pendingDocuments.length > 0 ? (
              <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-[11px] font-normal">
                {zh
                  ? (pendingDocuments.length === 1 ? '资料待核验' : `${pendingDocuments.length} 份待核验`)
                  : `${pendingDocuments.length} pending`}
              </Badge>
            ) : null}
            <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-info">
              <span>{zh ? '展开' : 'Expand'}</span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </span>
          </Button>
        </section>
        {modals}
      </>
    )
  }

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

  if (degraded) {
    return (
      <>
        <section
          aria-label={zh ? '诊前交接' : 'Previsit handoff'}
          data-handoff-collapsed="false"
          data-handoff-mode="degraded"
          className="mb-2 overflow-hidden rounded-lg border border-border bg-card"
        >
          <header className="flex flex-wrap items-center gap-2 border-b border-border/70 px-3 py-2">
            <h3 className="text-[13px] font-semibold text-foreground">{zh ? '诊前交接' : 'Previsit handoff'}</h3>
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
            <div className="ml-auto flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-expanded={true}
                className="h-6.5 gap-1 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info aria-expanded:bg-transparent aria-expanded:text-info"
                onClick={toggleCollapsed}
              >
                <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '收起' : 'Collapse'}</span>
              </Button>
            </div>
          </header>

          {priority}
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

          {factsList}
          {attachmentsStrip}
        </section>
        {modals}
      </>
    )
  }

  return (
    <>
      <section
        aria-label={zh ? '诊前交接' : 'Previsit handoff'}
        data-handoff-collapsed="false"
        data-handoff-mode="structured"
        className="mb-2 overflow-hidden rounded-lg border border-border bg-card"
      >
        <header className="flex flex-wrap items-center gap-2 border-b border-border/70 px-3 py-2">
          <h3 className="text-[13px] font-semibold text-foreground">{zh ? '诊前交接' : 'Previsit handoff'}</h3>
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
          <div className="ml-auto flex items-center gap-1">
            {handoff.messages.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-6.5 gap-1 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info"
                onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
                onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
                onClick={() => openRaw(undefined)}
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
              className="h-6.5 gap-1 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info aria-expanded:bg-transparent aria-expanded:text-info"
              onClick={toggleCollapsed}
            >
              <ChevronUpIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '收起' : 'Collapse'}</span>
            </Button>
          </div>
        </header>

        {priority}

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

        {handoff.questions.length > 0 ? (
          <div className="px-3.5 pb-2.5 text-[13.5px] text-muted-foreground wrap-anywhere">
            <span>{zh ? '想问医生：' : 'Questions for doctor: '}</span>
            <span className="font-medium text-foreground">{handoff.questions.join(zh ? '；' : '; ')}</span>
          </div>
        ) : null}

        {factsList}

        {attachmentsStrip}
      </section>
      {modals}
    </>
  )
}
