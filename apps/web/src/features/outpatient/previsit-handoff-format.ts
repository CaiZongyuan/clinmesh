export { formatFactStatus, formatVisitFactLabel } from '@clinmesh/contracts/visit-fact-display'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'

const SUBJECT_LABELS_ZH: Readonly<Record<VisitFact['subject'], string>> = {
  self: '本人',
  mother: '母亲',
  father: '父亲',
  brother: '兄弟',
  sister: '姐妹',
  spouse: '配偶',
  child: '子女',
  relative: '亲属',
}

const SUBJECT_LABELS_EN: Readonly<Record<VisitFact['subject'], string>> = {
  self: 'Self',
  mother: 'Mother',
  father: 'Father',
  brother: 'Brother',
  sister: 'Sister',
  spouse: 'Spouse',
  child: 'Child',
  relative: 'Relative',
}

export function formatFactSubject(subject: VisitFact['subject'], zh: boolean): string {
  return zh ? SUBJECT_LABELS_ZH[subject] : SUBJECT_LABELS_EN[subject]
}

export function pendingDocumentClues(handoff: PrevisitHandoff | undefined, liveLinkedClueIds: readonly string[] = []) {
  return handoff?.visitFacts.clues.filter(clue => !clue.clueId || !liveLinkedClueIds.includes(clue.clueId)) ?? []
}

export function hasRenderableHandoff(handoff: PrevisitHandoff | undefined, pendingClues = pendingDocumentClues(handoff)): handoff is PrevisitHandoff {
  if (!handoff) return false
  return (
    handoff.degraded === true
    || handoff.messages.length > 0
    || handoff.visitFacts.facts.length > 0
    || pendingClues.length > 0
    || handoff.questions.length > 0
    || handoff.priority !== undefined
    || handoff.chiefComplaint !== undefined
    || handoff.summary !== undefined
    || handoff.departmentMismatch !== undefined
  )
}

export function formatRespondent(handoff: PrevisitHandoff, zh: boolean): string {
  const { proxy, speakingFor } = handoff
  const subject = speakingFor && speakingFor !== 'self' ? formatFactSubject(speakingFor, zh) : undefined
  return [
    proxy && (zh ? `代述 · ${proxy}` : `Proxy · ${proxy}`),
    subject && (zh ? `为${subject}代填` : `On behalf of ${subject}`),
  ].filter(Boolean).join(' · ')
}

export interface GroupedHandoffFacts {
  readonly present: readonly VisitFact[]
  readonly absent: readonly VisitFact[]
  readonly unknown: readonly VisitFact[]
  readonly notAsked: readonly VisitFact[]
}

export function groupFactsByStatus(facts: readonly VisitFact[]): GroupedHandoffFacts {
  const present: VisitFact[] = []
  const absent: VisitFact[] = []
  const unknown: VisitFact[] = []
  const notAsked: VisitFact[] = []
  for (const fact of facts) {
    if (fact.status === 'present') present.push(fact)
    else if (fact.status === 'absent') absent.push(fact)
    else if (fact.status === 'unknown') unknown.push(fact)
    else notAsked.push(fact)
  }
  return { present, absent, unknown, notAsked }
}

export function formatShortDate(isoDate: string | undefined): string | undefined {
  if (!isoDate) return undefined
  const parts = isoDate.split('-')
  if (parts.length === 3 && parts[1] && parts[2]) {
    return `${parts[1]}-${parts[2]}`
  }
  return isoDate
}

export interface HighlightSegment {
  readonly text: string
  readonly highlighted: boolean
}

export function splitHighlightSegments(text: string, quotes: readonly string[]): HighlightSegment[] {
  const validQuotes = [...new Set(quotes.filter(quote => quote.length > 0))]
  if (validQuotes.length === 0) return [{ text, highlighted: false }]

  const ranges: Array<{ start: number; end: number }> = []
  for (const quote of validQuotes) {
    let cursor = 0
    while (cursor < text.length) {
      const idx = text.indexOf(quote, cursor)
      if (idx === -1) break
      ranges.push({ start: idx, end: idx + quote.length })
      cursor = idx + quote.length
    }
  }
  if (ranges.length === 0) return [{ text, highlighted: false }]

  ranges.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const range of ranges) {
    const last = merged.at(-1)
    if (!last || range.start > last.end) {
      merged.push({ ...range })
    } else if (range.end > last.end) {
      last.end = range.end
    }
  }

  const segments: HighlightSegment[] = []
  let pos = 0
  for (const range of merged) {
    if (range.start > pos) {
      segments.push({ text: text.slice(pos, range.start), highlighted: false })
    }
    segments.push({ text: text.slice(range.start, range.end), highlighted: true })
    pos = range.end
  }
  if (pos < text.length) {
    segments.push({ text: text.slice(pos), highlighted: false })
  }
  return segments
}
