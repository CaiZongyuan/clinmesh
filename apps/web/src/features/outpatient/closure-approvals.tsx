import type { SessionContext } from '@clinmesh/contracts/his'
import { closureListResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { z } from 'zod'
import { apiGet } from '../../shell/api-client.ts'
import { pendingClosureActions } from '../../shell/closure-intent-storage.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { WorkspaceHeaderActions } from '../../shell/workspace-card-layout.tsx'

type Closure = z.infer<typeof closureListResponseSchema>['closures'][number]
const Recovery = lazyWorkspace(() => import('./closure-receipt-recovery.tsx'))
const Editor = lazyWorkspace(() => import('./closure-approval-editor.tsx'))
const path = '/api/his/v1/longitudinal/closures'

function available(row: Closure) {
  return row.reports.filter(report => report.reviewedByMe && !report.superseded && !report.pendingReview
    && !row.releases?.some(item => item.reports.some(ref => ref.reportId === report.reportId && ref.reportVersion === report.reportVersion)))
}

export function ClosureApprovals({ scope, role, zh, session }: { scope: readonly unknown[]; role: string; zh: boolean; session: SessionContext }) {
  const [recovering, recover] = useState(false)
  const [selected, select] = useState<string>()
  const query = useQuery({ queryKey: [...scope, 'approvals'], retry: false, gcTime: 0, refetchInterval: 30000,
    queryFn: ({ signal }) => apiGet(path, closureListResponseSchema, signal, { practitionerRoleId: role }) })
  const pending = pendingClosureActions(session)
  const matches = (row: Closure, scope: { patientId: string; closureId: string }) =>
    row.patientId === scope.patientId && row.closureId === scope.closureId
  const rows = (query.isError ? [] : query.data?.closures ?? []).filter(row => row.changeset && (row.closureId === selected
    || row.changeset.draft || row.recalls?.length || row.releases?.length || available(row).length)
    || pending.some(intent => matches(row, intent.closureScope)))
  const missing = pending.filter(intent => !rows.some(row => matches(row, intent.closureScope)))
  const recovery = !missing.length ? null : recovering
    ? missing.map(intent => <Recovery key={intent.idempotencyKey} session={session} zh={zh} intent={intent} />)
    : <Button data-agent-hidden="" size="sm" variant="ghost" onClick={() => recover(true)}>
      {zh ? '待恢复闭环回执' : 'Pending closure receipts'} {missing.length}
    </Button>
  if (!rows.length) return recovery
  const title = zh ? '闭环签批' : 'Closure approval'
  const current = rows.find(row => row.closureId === selected)
  const buttons = rows.map(row => <Button variant="ghost" size="sm" key={row.closureId} onClick={() => select(row.closureId)}
    aria-label={`${title} · ${row.patientId} · ${row.closureId}`}>
    {title} · {row.patientId} · {row.kind} · {row.recalls?.length ? (zh ? '待追回' : 'Recall') : row.status} · {row.closureId}
  </Button>)
  return <>
    {recovery}
    <WorkspaceHeaderActions><Button variant="ghost" size="sm" onClick={() => select(rows.length === 1 ? rows[0]!.closureId : '')}>{title} {rows.length}</Button></WorkspaceHeaderActions>
    <section data-agent-hidden="" aria-label={zh ? '待签批闭环' : 'Pending closures'} className="flex max-h-32 flex-col overflow-auto">{buttons}</section>
    {selected !== undefined && <Dialog open onOpenChange={open => { if (!open) select(undefined) }}>
      <DialogContent data-agent-hidden="" className="max-h-[80vh] overflow-auto wrap-anywhere">
        <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{current ? `${current.patientId} · ${current.kind} · ${current.closureId}` : title}</DialogDescription></DialogHeader>
        {current ? <Editor key={current.closureId} row={current} reports={available(current)} zh={zh} session={session} unavailable={query.isError}
          refresh={async () => { await query.refetch() }} /> : buttons}
      </DialogContent>
    </Dialog>}
  </>
}
