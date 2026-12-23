import { useState, type ReactNode } from 'react'
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardListIcon,
  FileTextIcon,
  MessageSquareTextIcon,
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

// Remember standalone expanded preference per case across tab switches (default collapsed).
const expandedStateByCase = new Map<string, boolean>()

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
  selectedFact,
  zh,
  restoreTarget,
  close,
}: {
  caseId: string
  handoff: PrevisitHandoff | undefined
  answers: readonly PrevisitConsultationAnswer[]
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

  const [rawView, setRawView] = useState<{ open: boolean; fact?: VisitFact | undefined }>({ open: false })
  const [docWindow, setDocWindow] = useState<{ open: boolean; documentId?: string | undefined }>({ open: false })
  const [restoreTarget, setRestoreTarget] = useState<FocusRestoreSnapshot | undefined>(undefined)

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
    refetchInterval: query => enabled && !completed && query.state.data?.handoff?.visitFacts.clues.length ? 15000 : false,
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

  const openRaw = (fact?: VisitFact) => {
    setRawView({ open: true, fact })
  }

  const handoff = previsitQuery.data?.handoff
  const activeDocuments = (documentsQuery.data?.documents ?? []).filter(doc => !doc.hasSupplement)
  const pendingDocuments = activeDocuments.filter(doc => doc.available && !(doc.accepted && doc.accepted.length > 0))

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
  )

  const pendingClues = pendingDocumentClues(handoff, previsitQuery.data?.liveLinkedClueIds)
  if (!hasRenderableHandoff(handoff, pendingClues)) {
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

  const degraded = !handoff.organized
  const handedTime = (zh ? '交接 ' : 'Handoff ') + formatClinicalTime(handoff.handedAt, locale, now)
  const respondent = formatRespondent(handoff, zh)
  const methodLabel = handoff.method === 'reception'
    ? (zh ? '接诊时交出' : 'Handed off at consultation')
    : (zh ? '患者提交' : 'Submitted by patient')

  const triggerBadges: PrevisitReferenceBadge[] = []
  if (handoff.priority) {
    triggerBadges.push({ text: zh ? '优先' : 'Priority', variant: 'warning' })
  }
  if (degraded) {
    triggerBadges.push({ text: zh ? '未经整理' : 'Unorganized', variant: 'warning' })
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

  const label = zh ? '诊前交接' : 'Previsit handoff'

  return {
    kind: 'handoff',
    triggerMeta: {
      key: 'previsit-handoff',
      label,
      summary: triggerSummary,
      badges: triggerBadges,
      tone: handoff.priority || degraded ? 'warning' : 'default',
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
              className={cn('size-3.5 shrink-0', handoff.priority ? 'text-warning' : 'text-muted-foreground')}
            />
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
            <div className="ml-auto flex items-center gap-1">
              {handoff.messages.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="h-6 gap-1 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info"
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
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={onCollapse}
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

          {renderFactsList(true)}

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
