import { classifyClinicalNoteDraft } from '@clinmesh/contracts/clinical-proposal'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { useState, type ComponentProps } from 'react'
import { ClinicalFieldIssueList, InlineDraftFieldWrapper, type ScalarFieldDraftResolution } from '../clinical-proposal/index.ts'

export function noteDraftMode(resolution: ScalarFieldDraftResolution, value: string) {
  if (resolution.mode === 'none' || resolution.stale || resolution.draft.ambientSource) return undefined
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
  if (resolution.mode !== 'none' && (resolution.stale || resolution.draft.ambientSource)) {
    return <InlineDraftFieldWrapper {...props} />
  }
  const mode = noteDraftMode(resolution, currentDoctorValue)
  const conflict = resolution.mode === 'suggestion' && mode === 'conflict' ? resolution : undefined
  const append = mode === 'append' && resolution.mode === 'suggestion' ? resolution : undefined
  const draft = (mode === 'append' || mode === 'fill') && resolution.mode !== 'none' ? resolution.draft : undefined
  const zh = locale === 'zh-CN'
  return <div data-changeset-field={fieldPath} data-changeset-draft-mode={resolution.mode}
    className="min-w-0">
    {append && children}
    <div className={cn('group/block min-w-0 rounded-sm hover:bg-muted/40', draft && 'border-s-[3px] border-info/70 ps-2', conflict && 'border-s-[3px] border-warning/80 ps-2')}>
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <div className="group/original relative">
        {append ? <Textarea className="min-h-6 field-sizing-content resize-none border-transparent bg-transparent px-0 py-0 text-sm leading-6 shadow-none"
          aria-label={zh ? '助手补句' : 'Suggested addition'} disabled={disabled || pending}
          value={append.suggestionText.slice(currentDoctorValue.length)}
          onChange={event => props.onAppendSuggestion(append.draft, currentDoctorValue + event.currentTarget.value)} /> : children}
          {conflict && <ConflictUnderline original={currentDoctorValue} proposed={conflict.suggestionText} />}
        </div>
        {conflict && <div data-testid={`draft-suggestion-strip-${fieldPath}`} className="text-[13px] break-words text-muted-foreground">
          {zh ? '助手整理为 ' : 'Assistant proposes '}
          <strong className="rounded-sm bg-warning/15 px-1 font-medium text-foreground">{conflict.suggestionText}</strong>
          {' · '}{conflict.draft.rationale || conflict.draft.turnId}
        </div>}
      </div>
      {draft && !disabled && <div className="flex shrink-0 items-center gap-0.5">
        <div className="flex text-muted-foreground transition-opacity pointer-fine:opacity-0 group-focus-within/block:opacity-100 group-hover/block:opacity-100">
          <Button type="button" variant="ghost" size="xs" aria-expanded={open} onClick={() => setOpen(!open)}>{zh ? '来源' : 'Source'}</Button>
          <Button agentResponsibility type="button" variant="ghost" size="xs" disabled={pending}
            onClick={() => props.onDismissDraft(draft.draftId)}>{zh ? '不用' : 'Dismiss'}</Button>
        </div>
        <Button agentResponsibility type="button" variant="ghost" size="xs" className="text-info" disabled={pending}
          onClick={() => props.onAdoptFill(draft, false)}>{zh ? '确认' : 'Confirm'}</Button>
      </div>}
      {conflict && !disabled && <div className="flex gap-1">
        <Button agentResponsibility type="button" size="xs" variant="outline" disabled={pending}
          onClick={() => props.onReplaceWithSuggestion(conflict.draft, conflict.suggestionText)}>{zh ? '替换' : 'Replace'}</Button>
        <Button agentResponsibility type="button" size="xs" variant="outline" disabled={pending}
          onClick={() => props.onDismissDraft(conflict.draft.draftId)}>{zh ? '保留' : 'Keep'}</Button>
      </div>}
    </div>
    {open && draft && <div data-agent-hidden="" role="dialog" aria-label={zh ? '来源' : 'Source'} className="mt-1 rounded-md border bg-popover px-3 py-2 text-xs break-words text-popover-foreground shadow-sm">
      {draft.rationale || draft.turnId}
      {draft.sourceReferences.map(source => <p key={source.reference}>{source.reference} · v{source.versionId}</p>)}
    </div>}
    </div>
    <ClinicalFieldIssueList locale={locale} issues={resolution.issues} />
  </div>
}
