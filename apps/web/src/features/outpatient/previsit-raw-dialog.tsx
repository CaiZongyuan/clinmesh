import { useQueries } from '@tanstack/react-query'
import type {
  PrevisitAcceptedUtterance,
  PrevisitHandoff,
  PrevisitSupplement,
  PrevisitSuspectedRisk,
} from '@clinmesh/contracts/previsit-task'
import { visitFactsSchema, type VisitFact } from '@clinmesh/contracts/visit-facts'
import { Badge } from '@clinmesh/ui/components/badge'
import { apiGet } from '../../shell/api-client.ts'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import {
  formatFactStatus,
  formatFactSubject,
  formatRespondent,
  formatSupplementAuthor,
  formatSupplementSource,
  formatVisitFactLabel,
  splitHighlightSegments,
} from './previsit-handoff-format.ts'
import type { PrevisitConsultationAnswer } from './previsit-handoff-panel.tsx'
import { SourceWindow, type FocusRestoreSnapshot } from './source-window.tsx'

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

export interface PrevisitRawDialogProps {
  readonly caseId: string
  readonly handoff: PrevisitHandoff | undefined
  readonly answers: readonly PrevisitConsultationAnswer[]
  readonly practitionerRoleId?: string | undefined
  readonly recordSigned: boolean
  readonly selectedFact?: VisitFact | undefined
  readonly selectedRisk?: PrevisitSuspectedRisk | undefined
  readonly supplements: readonly PrevisitSupplement[]
  readonly unorganizedMessages: readonly PrevisitAcceptedUtterance[]
  readonly zh: boolean
  readonly restoreTarget?: FocusRestoreSnapshot | undefined
  readonly close: () => void
}

export default function PrevisitRawDialog({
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
}: PrevisitRawDialogProps) {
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

  const inConsultation = Boolean(
    selectedFact?.sources.some(source => source.kind === 'patient' && source.sessionId === caseId),
  )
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
