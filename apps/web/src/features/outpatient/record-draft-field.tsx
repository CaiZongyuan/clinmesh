import { classifyClinicalNoteDraft } from '@clinmesh/contracts/clinical-proposal'
import { CheckIcon, XIcon } from 'lucide-react'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { useRef, useState, type ComponentProps } from 'react'
import { ClinicalFieldIssueList, type InlineDraftFieldWrapper, type ScalarFieldDraftResolution } from '../clinical-proposal/index.ts'

export function noteDraftMode(resolution: ScalarFieldDraftResolution, value: string) {
  if (resolution.mode === 'none' || resolution.stale || resolution.draft.ambientSource?.examLane || resolution.draft.precheck.status === 'blocked') return undefined
  return resolution.mode === 'fill' ? 'fill' : classifyClinicalNoteDraft(value, resolution.suggestionText)
}

// 仅比较文本共同前后缀。差异标记不参与病历值或医学事实的判定。
function ConflictUnderline({ original, proposed }: { original: string; proposed: string }) {
  const text = Array.from(original)
  const suggestion = Array.from(proposed)
  const common = Math.min(text.length, suggestion.length)
  let start = 0
  let end = 0
  while (start < common && text[start] === suggestion[start]) start++
  while (end < common - start && text.at(-1 - end) === suggestion.at(-1 - end)) end++
  return <div aria-hidden="true" data-agent-hidden=""
    className="pointer-events-none absolute inset-0 overflow-hidden border border-transparent px-1 text-sm leading-6 whitespace-pre-wrap wrap-anywhere text-transparent group-focus-within/original:hidden">
    {text.slice(0, start).join('')}<mark className="border-b-2 border-warning/60 bg-transparent text-transparent">{text.slice(start, text.length - end).join('')}</mark>
    {text.slice(text.length - end).join('')}
  </div>
}

export function RecordDraftField(props: ComponentProps<typeof InlineDraftFieldWrapper>) {
  const [open, setOpen] = useState(false)
  const { resolution, currentDoctorValue, fieldPath, disabled, pending, locale, children } = props
  const [compare, setCompare] = useState(false)
  const lastAppend = useRef<{ draftId: string; value: string } | null>(null)
  const source = resolution.mode === 'none' ? undefined : resolution.draft.ambientSource
  const stale = resolution.mode !== 'none' && resolution.stale
  const mode = noteDraftMode(resolution, currentDoctorValue)
  const conflict = resolution.mode === 'suggestion' && (!mode || mode === 'conflict') ? resolution : undefined
  const review = conflict && (source || stale)
  const append = mode === 'append' && resolution.mode === 'suggestion' ? resolution : undefined
  const draft = (resolution.mode === 'fill' || mode === 'append' || mode === 'fill') && resolution.mode !== 'none' ? resolution.draft : undefined
  const zh = locale === 'zh-CN'
  return <div data-changeset-field={fieldPath} data-changeset-draft-mode={resolution.mode === 'none' ? undefined : resolution.mode}
    className="min-w-0">
    {append && children}
    <div className={cn('group/block min-w-0 rounded-sm hover:bg-muted/40', draft && 'bg-muted/50 ps-2', conflict && 'bg-muted/50 ps-2')}>
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <div className="group/original relative">
        {append ? <Textarea className="min-h-6 field-sizing-content resize-none border-transparent bg-transparent px-0 py-0 text-sm leading-6 shadow-none"
          aria-label={zh ? '助手补句' : 'Suggested addition'} disabled={disabled || pending}
          value={append.suggestionText.slice(currentDoctorValue.length)}
          onChange={event => props.onAppendSuggestion(append.draft, currentDoctorValue + event.currentTarget.value)} /> : children}
          {conflict && <ConflictUnderline original={currentDoctorValue} proposed={conflict.suggestionText} />}
        </div>
        {source && <details data-agent-hidden="" className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{source.examLane ? (zh ? '口述查体' : 'Dictated exam') : (zh ? '听写原句' : 'Transcript')} · {zh ? `第 ${source.seq + 1} 句` : `Segment ${source.seq + 1}`} · {source.startMs}–{source.endMs} ms</summary>
          <blockquote className="whitespace-pre-wrap break-words text-foreground">{source.text}</blockquote>
          <p className="break-all">{zh ? '会话' : 'Session'} {source.sessionId} · {zh ? '版本' : 'Version'} {source.streamId}</p>
        </details>}
        {conflict && <div data-testid={`draft-suggestion-strip-${fieldPath}`} className="text-[13px] break-words text-muted-foreground">
          {zh ? '助手整理为 ' : 'Assistant proposes '}
          <strong className="rounded-sm bg-warning/15 px-1 font-medium text-foreground">{conflict.suggestionText}</strong>
          {' · '}{conflict.draft.rationale || conflict.draft.turnId}
        </div>}
      </div>
      {draft && !disabled && <div data-testid={`draft-field-actions-${fieldPath}`}
        className="flex shrink-0 items-center text-muted-foreground transition-opacity pointer-fine:opacity-0 group-focus-within/block:opacity-100 group-hover/block:opacity-100">
        <Button type="button" variant="ghost" size="xs" aria-expanded={open} onClick={() => setOpen(!open)}>{zh ? '来源' : 'Source'}</Button>
        <Button agentResponsibility type="button" variant="ghost" size="xs" disabled={pending}
          aria-label={zh ? '忽略' : 'Ignore'} onClick={() => props.onDismissDraft(draft.draftId)}><XIcon /></Button>
        <Button agentResponsibility type="button" variant="ghost" size="xs" className="text-info" disabled={pending}
          aria-label={stale ? (zh ? '核对并采纳' : 'Verify and adopt') : (zh ? '采纳' : 'Adopt')}
          onClick={() => props.onAdoptFill(draft, stale)}><CheckIcon /></Button>
      </div>}
      {conflict && !disabled && <div className="flex flex-wrap gap-1" data-testid={compare ? `draft-suggestion-compare-${fieldPath}` : undefined}>
        {review && (compare
          ? <span className="basis-full text-xs">{currentDoctorValue} → {conflict.suggestionText}</span>
          : <Button type="button" variant="ghost" size="xs" data-testid={`draft-suggestion-trigger-${fieldPath}`}
              onClick={() => setCompare(true)}>{zh ? '对比' : 'Compare'}</Button>)}
        <Button agentResponsibility type="button" size="xs" variant="outline" disabled={pending}
          onClick={() => { setCompare(false); props.onReplaceWithSuggestion(conflict.draft, conflict.suggestionText, stale || undefined) }}>
          {stale ? (zh ? '核对并替换' : 'Verify and replace') : (zh ? '替换' : 'Replace')}</Button>
        {review && <Button agentResponsibility type="button" size="xs" variant="outline" disabled={pending}
          onClick={() => {
            const { draft, suggestionText } = conflict
            const last = lastAppend.current
            const retry = last?.draftId === draft.draftId && last.value === currentDoctorValue
            const value = retry ? currentDoctorValue : [currentDoctorValue.trimEnd(), suggestionText].filter(Boolean).join('\n')
            lastAppend.current = { draftId: draft.draftId, value }
            setCompare(false)
            props.onAppendSuggestion(draft, value, stale || undefined)
          }}>{stale ? (zh ? '核对并追加' : 'Verify and append') : (zh ? '追加' : 'Append')}</Button>}
        <Button agentResponsibility type="button" size="xs" variant="outline" disabled={pending}
          onClick={() => props.onDismissDraft(conflict.draft.draftId)}>{zh ? '保留' : 'Keep'}</Button>
      </div>}
    </div>
    {open && draft && <div data-agent-hidden="" role="dialog" aria-label={zh ? '来源' : 'Source'} className="mt-1 rounded-md border bg-popover px-3 py-2 text-xs break-words text-popover-foreground shadow-sm">
      {draft.rationale || draft.turnId}
      {draft.sourceReferences.map(source => <p key={source.reference}>{source.reference} · v{source.versionId}</p>)}
    </div>}
    </div>
    <ClinicalFieldIssueList locale={locale} issues={resolution.issues} stale={stale} />
  </div>
}
