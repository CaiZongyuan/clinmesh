import { classifyClinicalNoteDraft, type ClinicalChangesetGroupView } from '@clinmesh/contracts/clinical-proposal'
import { Button } from '@clinmesh/ui/components/button'
import { filterSafeAgentDrafts } from './merge-layer.ts'
import { noteFields } from './sign-facts.ts'

export function noteSignReview(group: ClinicalChangesetGroupView, zh: boolean) {
  const drafts = filterSafeAgentDrafts('clinical-note', group.agentDrafts)
  const counts = { manual: 0, adopted: 0, edited: 0, conflicts: 0 }
  const omitted: Array<{ id: string; label: string; text: string; field: string }> = []
  for (const [field, cn, en] of noteFields) {
    const path = 'clinicalNote.' + field
    const current = group.payload[field]
    if (typeof current === 'string' && current.trim()) {
      const mode = group.fieldOrigins?.[path]?.adoptionMode
      if (mode === 'ai-edited') counts.edited++
      else if (mode === 'ai-adopted' || mode === 'auto-applied') counts.adopted++
      else counts.manual++
    }
    for (const draft of drafts) {
      if (draft.fieldPath !== path || typeof draft.value !== 'string') continue
      const kind = draft.ambientSource?.examLane ? 'fill' : classifyClinicalNoteDraft(current, draft.value)
      if (kind === 'conflict') counts.conflicts++
      else omitted.push({
        id: draft.draftId, label: zh ? cn : en, field,
        text: kind === 'append' ? draft.value.slice(String(current).length).trim() : draft.value,
      })
    }
  }
  return { ...counts, omitted, canConfirm: omitted.some(item => drafts.some(draft =>
    draft.draftId === item.id && !draft.stale && !draft.ambientSource?.examLane)) }
}

export function NoteOrigins({ review, zh, onConfirm, disabled }: {
  review: ReturnType<typeof noteSignReview>
  zh: boolean
  disabled: boolean
  onConfirm: (() => void) | undefined
}) {
  const entries = [
    [zh ? '医生手写' : 'Manual', review.manual],
    [zh ? '采纳助手整理' : 'Adopted', review.adopted],
    [zh ? '基于助手修改' : 'Edited', review.edited],
    [zh ? '未确认，不写入' : 'Omitted', review.omitted.length],
    [zh ? '冲突待选' : 'Conflicts', review.conflicts],
  ] as const
  return <aside className="space-y-3 rounded-md bg-muted/40 p-3 text-sm">
    <h4 className="font-semibold">{zh ? '内容来源' : 'Sources'}</h4>
    <dl className="space-y-2">
      {entries.map(([label, count], index) => <div key={label}
        className={`flex justify-between gap-2 ${index === 4 && count ? 'text-warning' : 'text-muted-foreground'}`}>
        <dt>{label}</dt><dd className="font-medium tabular-nums">{count}</dd>
      </div>)}
    </dl>
    {review.canConfirm && onConfirm && <Button agentResponsibility size="sm" type="button" variant="outline"
      disabled={disabled} onClick={onConfirm}>{zh ? '全部确认' : 'Confirm all'}</Button>}
  </aside>
}
