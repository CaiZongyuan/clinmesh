import {
  CHANGESET_GROUP_ROOT_PREFIX,
  downstreamReturnDraftGroupId,
  inspectDownstreamReturnOccupancy,
  isDownstreamReturnLinkedGroup,
  type ClinicalChangesetGroupView,
  type EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatChangesetGroupLabel } from './merge-layer.ts'
import type { ClinicalChangesetController } from './use-clinical-changeset.ts'

const sourceLabels = {
  'internal-pharmacist-review': ['药师审方', 'Pharmacist review'],
  'internal-ward-nurse-verification': ['病区护士校对', 'Ward nurse verification'],
  'internal-pharmacist-dispensing': ['住院药师发药', 'Inpatient pharmacist'],
  'external-system': ['医院系统', 'Hospital system'],
} as const

function resubmissionEdit(group: ClinicalChangesetGroupView, groups: readonly ClinicalChangesetGroupView[], changesetId: string | undefined): EditGroupInput {
  if (!changesetId || group.downstreamStatusSeq == null) throw new Error('退回信息不完整，请刷新后重试')
  const root = group.groupKind === 'longitudinal-action' ? 'longitudinalAction' : CHANGESET_GROUP_ROOT_PREFIX[group.groupKind]
  return { groupId: downstreamReturnDraftGroupId(group, groups), groupKind: group.groupKind, action: 'patch',
    returnSource: { changesetId, groupId: group.groupId, downstreamStatusSeq: group.downstreamStatusSeq },
    ...(group.investigationKind ? { investigationKind: group.investigationKind } : {}),
    ...(group.orderAction ? { orderAction: group.orderAction } : {}),
    operations: Object.entries(group.payload).map(([field, value]) => ({ kind: 'set', fieldPath: `${root}.${field}`, value })),
  }
}

function isLinkedDraft(draft: ClinicalChangesetGroupView, original: ClinicalChangesetGroupView) {
  return isDownstreamReturnLinkedGroup(draft, original)
}

export function DownstreamReturnPanel({ groups, changesetId, locale, readOnly = false, disabled = false, onResubmit, onAbandon }: {
  readonly changesetId?: string | undefined
  readonly groups: readonly ClinicalChangesetGroupView[]
  readonly locale: WorkspaceLocale
  readonly readOnly?: boolean
  readonly disabled?: boolean
  readonly onResubmit?: ((edit: EditGroupInput) => Promise<unknown>) | undefined
  readonly onAbandon?: ((group: ClinicalChangesetGroupView) => Promise<unknown>) | undefined
}) {
  const [pending, setPending] = useState(false), [error, setError] = useState('')
  const zh = locale === 'zh-CN'
  const [selectedId, setSelectedId] = useState<string>()
  const corrections = new Map<string, React.ReactNode>()
  const returned = groups.flatMap(group => {
    const records = new Map<number | null | undefined, ClinicalChangesetGroupView>()
    for (const record of group.returnHistory ?? []) {
      if (record.returnResolution !== 'correction') {
        records.set(record.downstreamStatusSeq, { ...group, ...record })
        continue
      }
      const key = `${group.groupId}:${record.downstreamStatusSeq}`
      const label = record.downstreamStatus === 'returned'
        ? (zh ? '已完成 · 退回更正' : 'Completed · Return correction')
        : (zh ? '已完成 · 取消更正' : 'Completed · Cancellation correction')
      corrections.set(key, <section key={key} className="border-t py-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{formatChangesetGroupLabel(group.groupKind, group.investigationKind, locale)}</span>
          <Badge variant="outline">{label}</Badge>
          <span className="text-xs text-muted-foreground">{[sourceLabels[record.downstreamSource][zh ? 0 : 1], record.returnedBy].filter(Boolean).join(' · ')}</span>
        </div>
        <p className="mt-2 whitespace-pre-wrap">{record.downstreamReason}</p>
      </section>)
    }
    if (group.downstreamStatus === 'returned' || group.downstreamStatus === 'cancelled') {
      records.set(group.downstreamStatusSeq, group)
    }
    return [...records.values()]
  })
  if (returned.length === 0 && corrections.size === 0) return null
  const run = async (action: () => Promise<unknown>) => {
    setPending(true); setError('')
    try { await action() } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setPending(false) }
  }
  const unresolved = returned.filter(group => !group.returnResolution)
  const history = returned.filter(group => group.returnResolution)
  const occupancyCandidates = groups.map(candidate => ({
    ...candidate,
    agentDraftCount: candidate.agentDrafts.length,
  }))
  const existingDraft = (group: ClinicalChangesetGroupView) => inspectDownstreamReturnOccupancy(
    group,
    occupancyCandidates,
  ).blockingDraft
  const showDraft = (draft: ClinicalChangesetGroupView) => {
    const selector = draft.investigationKind ? `[data-changeset-investigation="${draft.investigationKind}"]` : '[data-changeset-section="prescription"]'
    const target = document.querySelector<HTMLElement>(selector) ?? document.querySelector<HTMLElement>('[data-changeset-sign-bar]')
    target?.scrollIntoView?.({ block: 'center' })
    target?.focus()
  }
  const renderGroup = (group: ClinicalChangesetGroupView) => {
    const draft = !readOnly && !group.returnResolution ? existingDraft(group) : undefined
    const linked = draft && isLinkedDraft(draft, group)
    const rxMeta = group.groupKind === 'prescription-sheet' ? group.prescriptionMeta : undefined
    const rxItemCount = group.groupKind === 'prescription-sheet' && Array.isArray(group.payload.items)
      ? group.payload.items.length
      : undefined
    const rxBatchLabel = rxMeta?.batchTotal && rxMeta.batchTotal > 1 && rxMeta.batchSequence
      ? `${rxMeta.batchSequence}/${rxMeta.batchTotal}`
      : null
    return <section tabIndex={-1} key={`${group.groupId}:${group.downstreamStatusSeq}`} data-returned-group-id={group.groupId} data-returned-prescription-id={rxMeta?.prescriptionId} data-returned-seq={group.downstreamStatusSeq} className={group.returnResolution || readOnly ? 'border-t py-2 text-sm' : 'rounded-md border border-warning/40 bg-warning/5 p-3 text-sm'}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{formatChangesetGroupLabel(group.groupKind, group.investigationKind, locale)}</span>
        {rxMeta ? <Badge variant="secondary" className="font-mono text-xs tabular-nums">{rxMeta.prescriptionNumber}</Badge> : null}
        {rxMeta?.category === 'external' ? <Badge variant="outline">{zh ? '外延' : 'External'}</Badge> : null}
        {rxBatchLabel ? <Badge variant="outline" className="font-mono text-xs tabular-nums">{rxBatchLabel}</Badge> : null}
        {rxItemCount !== undefined && rxItemCount > 0 ? <span className="text-xs text-muted-foreground tabular-nums">{zh ? `${rxItemCount} 味药` : `${rxItemCount} med(s)`}</span> : null}
        <Badge variant={group.returnResolution || readOnly ? 'outline' : 'warning'}>{group.downstreamStatus === 'cancelled' ? (zh ? '下游已取消' : 'Cancelled downstream') : (zh ? '已退回' : 'Returned')}</Badge>
        {group.downstreamSource ? <span className="text-xs text-muted-foreground">{sourceLabels[group.downstreamSource][zh ? 0 : 1]}</span> : null}
        {group.returnResolution ? <Badge variant="outline">{group.returnResolution === 'resubmitted' ? (zh ? '已重新签批' : 'Resubmitted') : (zh ? '已放弃' : 'Abandoned')}</Badge> : null}
      </div>
      <p className="mt-2 whitespace-pre-wrap">{group.downstreamReason}</p>
      {!readOnly && group.returnResolution === null ? <div className="mt-2 flex flex-wrap gap-2">
        {onResubmit ? <Button size="sm" variant="outline" agentResponsibility disabled={disabled || pending} onClick={() => {
          setSelectedId(group.groupId)
          if (!draft) void run(() => onResubmit(resubmissionEdit(group, groups, changesetId)))
        }}>{zh ? '修改后重签' : 'Edit and resubmit'}</Button> : null}
        {onAbandon ? <Button size="sm" variant="outline" disabled={disabled || pending} data-agent-confirm={zh ? '放弃被退回或取消的组' : 'Abandon returned group'} onClick={() => { void run(() => onAbandon(group)) }}>{zh ? '放弃本组' : 'Abandon group'}</Button> : null}
      </div> : null}
      {draft && linked ? <p className="mt-2 text-muted-foreground">{zh ? '已创建重签草稿，待签批' : 'Resubmission draft awaiting signature'}</p> : null}
      {draft && !linked && selectedId === group.groupId ? <div role="alert" className="mt-2 flex flex-wrap items-center gap-2">
        {zh ? '此处已有独立草稿，未覆盖或关联。请先签批或丢弃现有草稿。' : 'A separate draft exists. Sign or discard it first. No changes were made.'}
        <Button size="sm" variant="outline" onClick={() => showDraft(draft)}>{zh ? '查看现有草稿' : 'View existing draft'}</Button>
      </div> : null}
    </section>
  }
  return <div className="flex flex-col gap-2" data-downstream-returns="">
    {unresolved.map(renderGroup)}
    {[...corrections.values()]}
    {history.length ? <details key={history.length}>
      <summary className="cursor-pointer text-sm text-muted-foreground">{zh ? '退回历史' : 'Return history'} ({history.length})</summary>
      {history.map(renderGroup)}
    </details> : null}
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
  </div>
}

export function ClinicalDownstreamReturns({ controller, groups, locale, readOnly = false, disabled = false }: {
  readonly controller: ClinicalChangesetController
  readonly groups?: readonly ClinicalChangesetGroupView[] | undefined
  readonly locale: WorkspaceLocale
  readonly readOnly?: boolean
  readonly disabled?: boolean
}) {
  return <DownstreamReturnPanel changesetId={controller.changeset?.changesetId} groups={groups ?? controller.changeset?.groups ?? []} locale={locale}
    readOnly={readOnly || controller.changeset?.status === 'closed'} disabled={disabled || controller.changeset?.status === 'executing' || controller.editMutation.isPending || controller.recoverMutation.isPending || controller.signMutation.isPending}
    onResubmit={edit => controller.enqueueEdit([edit])}
    onAbandon={group => controller.recoverMutation.mutateAsync({ groupId: group.groupId, expectedGroupStatus: 'committed', action: 'discard' })} />
}
