import { formatFactStatus, formatVisitFactLabel } from '@clinmesh/contracts/visit-fact-display'
export { formatFactStatus, formatVisitFactLabel }
import type { ExternalDocumentRecognition } from '@clinmesh/contracts/external-documents'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import type { PrevisitHandoff, PrevisitSupplement } from '@clinmesh/contracts/previsit-task'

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

export function hasRenderableHandoff(
  handoff: PrevisitHandoff | undefined,
  pendingClues = pendingDocumentClues(handoff),
  supplements: readonly PrevisitSupplement[] = [],
): handoff is PrevisitHandoff {
  if (!handoff) return false
  return (
    handoff.degraded === true
    || handoff.messages.length > 0
    || (handoff.unorganizedMessages?.length ?? 0) > 0
    || (handoff.suspectedRisks?.length ?? 0) > 0
    || supplements.length > 0
    || handoff.visitFacts.facts.length > 0
    || pendingClues.length > 0
    || handoff.questions.length > 0
    || handoff.priority !== undefined
    || handoff.chiefComplaint !== undefined
    || handoff.summary !== undefined
    || handoff.departmentMismatch !== undefined
  )
}

/**
 * 区分完全未经智能整理的降级态（PF-10 / mixed）与“已有结构化事实 + 并发接诊未整理原话”（A07）。
 */
export function isHandoffDegraded(handoff: PrevisitHandoff): boolean {
  if (handoff.degraded === true) return true
  if (handoff.organized) return false
  const hasUnorganized = (handoff.unorganizedMessages?.length ?? 0) > 0
  const hasStructured = handoff.visitFacts.facts.length > 0
    || handoff.chiefComplaint !== undefined
    || handoff.summary !== undefined
  return !(hasUnorganized && hasStructured)
}

export interface FirstLayerHighlights {
  readonly keyHistoryMedAllergy: readonly string[]
  readonly pendingVerificationItems: readonly string[]
}

/**
 * 生成第一层摘要标签：重要病史/用药/过敏与待核实项。
 * 刻意避免复写第二层四态精确文案“存在/否认/不详/未问及”，保持层级清爽且兼容既有单测。
 */
export function summarizeFirstLayerHighlights(
  facts: readonly VisitFact[],
  handoff: PrevisitHandoff,
  zh: boolean,
): FirstLayerHighlights {
  const keyHistoryMedAllergy: string[] = []
  const pendingVerificationItems: string[] = []
  const patientSubject = handoff.speakingFor ?? 'self'

  for (const fact of facts) {
    const label = formatVisitFactLabel(fact, zh)
    const subjectPrefix = fact.subject !== patientSubject ? `${formatFactSubject(fact.subject, zh)}·` : ''
    const isKeyDomain = fact.concept.startsWith('history.')
      || fact.concept.startsWith('med.')
      || fact.concept.startsWith('allergy.')
    if (isKeyDomain && (fact.status === 'present' || fact.status === 'absent')) {
      keyHistoryMedAllergy.push(
        fact.status === 'absent'
          ? (zh ? `${subjectPrefix}无${label}` : `${subjectPrefix}no ${label}`)
          : `${subjectPrefix}${label}`,
      )
    } else if (fact.status === 'unknown') {
      const reason = fact.unknownReason === 'declined'
        ? (zh ? '暂不回答' : 'declined')
        : (zh ? '记忆不清' : 'unclear')
      pendingVerificationItems.push(`${subjectPrefix}${label}（${reason}）`)
    } else if (fact.status === 'not-asked') {
      pendingVerificationItems.push(zh ? `${subjectPrefix}${label}（待询问）` : `${subjectPrefix}${label} (to ask)`)
    }
  }

  return { keyHistoryMedAllergy, pendingVerificationItems }
}

export function formatSupplementAuthor(author: PrevisitSupplement['author'], zh: boolean): string {
  if (author === 'family') return zh ? '家属补充' : 'Family'
  return zh ? '患者本人' : 'Patient'
}

export function formatSupplementSource(source: PrevisitSupplement['source'], zh: boolean): string {
  if (source === 'patient-voice') return zh ? '语音转写' : 'Voice'
  return zh ? '文字输入' : 'Text'
}

export function formatDocumentCategory(
  category: ExternalDocumentRecognition['category'],
  reportKind: ExternalDocumentRecognition['reportKind'],
  zh: boolean,
): string | undefined {
  switch (category) {
    case 'report':
      if (reportKind === 'lab') return zh ? '检验报告' : 'Lab report'
      if (reportKind === 'exam') return zh ? '检查报告' : 'Exam report'
      return zh ? '医疗报告' : 'Medical report'
    case 'medication-box':
      return zh ? '药盒' : 'Medication box'
    case 'prescription':
      return zh ? '处方' : 'Prescription'
    case 'other':
      return zh ? '其他资料' : 'Other material'
    case 'irrelevant':
      return zh ? '无关资料' : 'Irrelevant'
    case 'unrecognized':
      return zh ? '未识别' : 'Unrecognized'
    default:
      return undefined
  }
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
