import { changesetGroupSlotKey, CHANGESET_GROUP_ROOT_PREFIX, downstreamReturnDraftGroupId, type ClinicalChangesetGroupView, type EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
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

function resubmissionEdit(group: ClinicalChangesetGroupView, groups: readonly ClinicalChangesetGroupView[]): EditGroupInput {
  const root = group.groupKind === 'longitudinal-action' ? 'longitudinalAction' : CHANGESET_GROUP_ROOT_PREFIX[group.groupKind]
  return { groupId: downstreamReturnDraftGroupId(group, groups), groupKind: group.groupKind, action: 'patch',
    ...(group.investigationKind ? { investigationKind: group.investigationKind } : {}),
    ...(group.orderAction ? { orderAction: group.orderAction } : {}),
    operations: Object.entries(group.payload).map(([field, value]) => ({ kind: 'set', fieldPath: `${root}.${field}`, value })),
  }
}

export function DownstreamReturnPanel({ groups, locale, readOnly = false, disabled = false, onResubmit, onAbandon }: {
  readonly groups: readonly ClinicalChangesetGroupView[]
  readonly locale: WorkspaceLocale
  readonly readOnly?: boolean
  readonly disabled?: boolean
  readonly onResubmit?: ((edit: EditGroupInput) => Promise<unknown>) | undefined
  readonly onAbandon?: ((group: ClinicalChangesetGroupView) => Promise<unknown>) | undefined
}) {
  const [pending, setPending] = useState(false), [error, setError] = useState('')
  const zh = locale === 'zh-CN'
  const returned = groups.filter(group => group.downstreamStatus === 'returned' || group.downstreamStatus === 'cancelled')
  if (returned.length === 0) return null
  const run = async (action: () => Promise<unknown>) => {
    setPending(true); setError('')
    try { await action() } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setPending(false) }
  }
  return <div className="flex flex-col gap-2" data-downstream-returns="">
    {returned.map(group => <section key={group.groupId} data-returned-group-id={group.groupId} className="rounded-md border border-warning/40 bg-warning/5 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{formatChangesetGroupLabel(group.groupKind, group.investigationKind, locale)}</span>
        <Badge variant="warning">{group.downstreamStatus === 'cancelled' ? (zh ? '下游已取消' : 'Cancelled downstream') : (zh ? '已退回' : 'Returned')}</Badge>
        {group.downstreamSource ? <span className="text-xs text-muted-foreground">{sourceLabels[group.downstreamSource][zh ? 0 : 1]}</span> : null}
        {group.returnResolution ? <Badge variant="outline">{group.returnResolution === 'resubmitted' ? (zh ? '已重新签批' : 'Resubmitted') : (zh ? '已放弃' : 'Abandoned')}</Badge> : null}
      </div>
      <p className="mt-2 whitespace-pre-wrap">{group.downstreamReason}</p>
      {!readOnly && group.returnResolution === null ? <div className="mt-2 flex flex-wrap gap-2">
        {onResubmit ? <Button size="sm" variant="outline" agentResponsibility disabled={disabled || pending} onClick={() => { void run(() => onResubmit(resubmissionEdit(group, groups))) }}>{zh ? '修改后重签' : 'Edit and resubmit'}</Button> : null}
        {onAbandon ? <Button size="sm" variant="outline" disabled={disabled || pending} data-agent-confirm={zh ? '放弃被退回或取消的组' : 'Abandon returned group'} onClick={() => { void run(() => onAbandon(group)) }}>{zh ? '放弃本组' : 'Abandon group'}</Button> : null}
      </div> : null}
    </section>)}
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
  return <DownstreamReturnPanel groups={groups ?? controller.changeset?.groups ?? []} locale={locale}
    readOnly={readOnly || controller.changeset?.status === 'closed'} disabled={disabled || controller.changeset?.status === 'executing' || controller.editMutation.isPending || controller.recoverMutation.isPending || controller.signMutation.isPending}
    onResubmit={async edit => {
      const existing = controller.changeset?.groups.find(group => group.status === 'draft' && (
        edit.groupKind === 'inpatient-order'
          ? group.groupId === edit.groupId
          : changesetGroupSlotKey(group.groupKind, group.investigationKind) === changesetGroupSlotKey(edit.groupKind, edit.investigationKind)
      ))
      if (!existing) await controller.enqueueEdit([edit])
    }}
    onAbandon={group => controller.recoverMutation.mutateAsync({ groupId: group.groupId, expectedGroupStatus: 'committed', action: 'discard' })} />
}
