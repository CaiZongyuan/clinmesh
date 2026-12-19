import type { EncounterReviewFieldChange } from '@clinmesh/contracts/encounter-review'
import { classifyClinicalNoteDraft, type ClinicalChangesetGroupView } from '@clinmesh/contracts/clinical-proposal'
import { MicIcon, SparklesIcon } from 'lucide-react'
import { useRef, type ComponentProps } from 'react'
import { ClinicalFieldIssueList, type InlineDraftFieldWrapper, type ScalarFieldDraftResolution } from '../clinical-proposal/index.ts'
import { RecordSuggestionRow, type Decision } from './record-suggestion-row.tsx'

export function noteFieldLimit(path: string) {
  return path === 'clinicalNote.chiefComplaint' ? 1_000 : path === 'clinicalNote.presentIllness' ? 5_000 : 4_000
}

export function noteDraftMode(resolution: ScalarFieldDraftResolution, value: string, group?: ClinicalChangesetGroupView) {
  if (resolution.mode === 'none' || resolution.stale || resolution.draft.ambientSource?.examLane || resolution.draft.precheck.status === 'blocked') return undefined
  const path = resolution.draft.fieldPath
  const text = resolution.mode === 'fill' ? resolution.draftValue : resolution.suggestionText
  if (text.length > noteFieldLimit(path)) return undefined
  return resolution.mode === 'fill' ? 'fill' : classifyClinicalNoteDraft(value, resolution.suggestionText,
    group?.fieldOrigins?.[path], group?.lockedFieldPaths.includes(path))
}

export function RecordDraftField(props: ComponentProps<typeof InlineDraftFieldWrapper> & {
  group?: ClinicalChangesetGroupView | undefined
  review?: Decision | undefined
  change?: EncounterReviewFieldChange | undefined
}) {
  const { resolution, currentDoctorValue: current, fieldPath, disabled, pending, locale, children, group } = props
  const zh = locale === 'zh-CN'
  const lastAppend = useRef<{ draftId: string; value: string; base: string } | null>(null)
  const mode = noteDraftMode(resolution, current, group)
  let decision = props.review
  if (resolution.mode !== 'none') {
    const { draft, stale } = resolution
    const source = draft.ambientSource
    const background = draft.turnId.startsWith('ambient-trigger:')
    const conflict = mode === 'conflict'
    const append = resolution.mode === 'suggestion' && (stale || !!source?.examLane || !!source && mode !== 'conflict')
    const proposed = resolution.mode === 'fill' ? resolution.draftValue : resolution.suggestionText
    const retry = lastAppend.current?.draftId === draft.draftId && lastAppend.current.value === current
    const base = retry ? lastAppend.current!.base : current
    const merge = (text: string) => append ? [base.trimEnd(), text].filter(Boolean).join('\n') : text
    const merged = merge(proposed)
    const validate = (text: string) => text.length > noteFieldLimit(fieldPath) ? (zh ? '超出字段长度限制' : 'Field too long') : undefined
    decision = {
      state: !mode ? 'review' : conflict ? 'conflict' : 'suggestion',
      icon: source ? MicIcon : SparklesIcon,
      chip: source ? (zh ? '听写' : 'Dictation') : (zh ? '助手' : 'Assistant'),
      source: source ? <>
        <p>{source.examLane ? (zh ? '口述查体' : 'Dictated exam') : (zh ? '听写原句' : 'Transcript')} · {zh ? '第 ' + (source.seq + 1) + ' 句' : source.seq + 1} · {source.startMs}–{source.endMs} ms</p>
        <blockquote>{source.text}</blockquote>
        <p>{zh ? '会话' : 'Session'} {source.sessionId} · {zh ? '版本' : 'Version'} {source.streamId}</p>
      </> : <>
        <blockquote>{props.change?.sourceQuote ?? proposed}</blockquote><p>{draft.rationale}</p>
        {draft.sourceReferences.map(ref => <p key={ref.reference}>{ref.reference} · v{ref.versionId}</p>)}
        <p>{!background && <>{zh ? '轮次' : 'Turn'} {draft.turnId} · </>}{draft.proposedAt}</p>
      </>,
      changed: stale,
      original: resolution.mode === 'suggestion' ? base : '',
      proposed: merged, editValue: proposed,
      validate: text => validate(merge(text)),
      reason: draft.precheck.status === 'blocked' ? draft.precheck.issues[0]?.message ?? (zh ? '预检未通过' : 'Blocked') : validate(merged)
        ?? (props.review && !conflict ? (zh ? '请先核对修订报告' : 'Review the revised report first') : undefined),
      acceptLabel: append ? stale ? (zh ? '核对并追加' : 'Verify and append') : (zh ? '追加' : 'Append')
        : conflict ? (zh ? '替换' : 'Replace') : stale ? (zh ? '核对并采纳' : 'Verify and adopt') : undefined,
      accept(text) {
        if (append) {
          const value = merge(text ?? proposed)
          lastAppend.current = { draftId: draft.draftId, value, base }
          props.onAppendSuggestion(draft, value, stale || undefined)
        } else if (text !== undefined || conflict) props.onReplaceWithSuggestion(draft, text ?? proposed, stale || undefined)
        else props.onAdoptFill(draft, stale)
      },
      dismiss: () => props.onDismissDraft(draft.draftId),
    }
  }
  return <div data-changeset-field={fieldPath}
    data-changeset-draft-mode={resolution.mode === 'none' ? undefined : resolution.mode} className="min-w-0">
    <RecordSuggestionRow decision={decision} path={fieldPath} zh={zh}
      identity={resolution.mode === 'none' ? undefined : resolution.draft.draftId} disabled={!!disabled || !!pending}>{children}</RecordSuggestionRow>
    <ClinicalFieldIssueList locale={locale} issues={resolution.issues} stale={false} />
  </div>
}
