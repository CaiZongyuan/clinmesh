import { closureCommandResponseSchema, closureListResponseSchema, type closureActionsSchema } from '@clinmesh/contracts/longitudinal-care'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { z } from 'zod'
import { apiGet, apiMutation } from '../../shell/api-client.ts'
import { WorkspaceHeaderActions } from '../../shell/workspace-card-layout.tsx'

type Closure = z.infer<typeof closureListResponseSchema>['closures'][number]
type Actions = z.infer<typeof closureActionsSchema>
const path = '/api/his/v1/longitudinal/closures'

function available(row: Closure) {
  return row.reports.filter(report => report.reviewedByMe && !report.superseded && !report.pendingReview
    && !row.releases?.some(item => item.reports.some(ref => ref.reportId === report.reportId && ref.reportVersion === report.reportVersion)))
}

export function ClosureApprovals({ scope, role, zh }: { scope: readonly unknown[]; role: string; zh: boolean }) {
  const [selected, select] = useState<string>()
  const query = useQuery({ queryKey: [...scope, 'approvals'], retry: false, gcTime: 0, refetchInterval: 30000,
    queryFn: ({ signal }) => apiGet(path, closureListResponseSchema, signal, { practitionerRoleId: role }) })
  const rows = query.data?.closures.filter(row => row.changeset && (row.closureId === selected
    || row.changeset.draft || row.recalls?.length || row.releases?.length || available(row).length)) ?? []
  if (!rows.length) return null
  const title = zh ? '闭环签批' : 'Closure approval'
  const current = rows.find(row => row.closureId === selected)
  const buttons = rows.map(row => <Button variant="ghost" size="sm" key={row.closureId} onClick={() => select(row.closureId)}>
    {title} · {row.patientId} · {row.recalls?.length ? (zh ? '待追回' : 'Recall') : row.status}
  </Button>)
  return <>
    <WorkspaceHeaderActions><Button variant="ghost" size="sm" onClick={() => select(rows.length === 1 ? rows[0]!.closureId : '')}>{title} {rows.length}</Button></WorkspaceHeaderActions>
    <section data-agent-hidden="" aria-label={zh ? '待签批闭环' : 'Pending closures'} className="flex max-h-32 flex-col overflow-auto">{buttons}</section>
    {selected !== undefined && <Dialog open onOpenChange={open => { if (!open) select(undefined) }}>
      <DialogContent data-agent-hidden="" className="max-h-[80vh] overflow-auto wrap-anywhere">
        <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{current?.patientId ?? title}</DialogDescription></DialogHeader>
        {current ? <Editor key={current.closureId} row={current} zh={zh} role={role} unavailable={query.isError}
          refresh={async () => { await query.refetch() }} /> : buttons}
      </DialogContent>
    </Dialog>}
  </>
}

function Editor({ row, role, zh, refresh, unavailable }: { row: Closure; role: string; zh: boolean; refresh: () => Promise<void>; unavailable: boolean }) {
  const { revision, patientId, closureId, pendingRequestIds } = row
  const { changesetId, rev, draft, previewed } = row.changeset!
  const reports = available(row)
  const [selection, select] = useState<string>()
  const reportKey = (report: { reportId: string; reportVersion: number }) => `${report.reportId} v${report.reportVersion}`
  const selected = reports.find(report => reportKey(report) === selection) ?? reports[0]
  const actions = draft?.actions ?? []
  const saved = actions.find(item => item.kind === 'release' && selected && item.reports.some(ref => reportKey(ref) === reportKey(selected)))
  const release = saved?.kind === 'release' ? saved : undefined
  const base = JSON.stringify([changesetId, rev, revision])
  const initial = { base, explanation: release?.explanation ?? '', nextStep: release?.nextStep ?? '', note: '',
    notify: release?.notify ?? true, needsFollowup: release?.needsFollowup ?? false, acceptedBy: '' }
  const [intent, setIntent] = useState<typeof initial>()
  const form = intent ?? initial
  const { explanation, nextStep, note, notify, needsFollowup, acceptedBy } = form
  const stale = form.base !== base
  const dirty = !!intent
  const [key] = useState(() => crypto.randomUUID())
  const mutation = useMutation({
    mutationFn: ({ operation, actions }: { operation: 'edit' | 'preview' | 'apply'; actions?: Actions }) =>
      apiMutation(`${path}/${encodeURIComponent(closureId)}/actions/${operation}`, closureCommandResponseSchema,
        { revision, patientId, changesetId, rev, actions }, { practitionerRoleId: role, idempotencyKey: operation === 'edit' ? crypto.randomUUID() : `${key}-${revision}-${rev}-${operation}` }),
    onSuccess: (_, variables) => {
      if (variables.operation === 'edit') setIntent(undefined)
    },
    onSettled: refresh,
  })
  const edit = (action: Actions[number]) => {
    const group = [...actions]
    const index = group.findIndex(item => action.kind === 'release' ? item === release : item.kind === action.kind
      && (action.kind === 'finish' || ('releaseId' in item && item.releaseId === action.releaseId)))
    if (index >= 0) group[index] = action
    else group.splice(group.at(-1)?.kind === 'finish' ? group.length - 1 : group.length, 0, action)
    mutation.mutate({ operation: 'edit', actions: group })
  }
  const disabled = mutation.isPending || stale || unavailable
  return <>
    <p>{zh ? '待回申请' : 'Outstanding orders'} · {pendingRequestIds.join('、') || '0'}</p>
    {unavailable && <p role="alert">{zh ? '刷新失败，暂停签批' : 'Refresh failed. Signing paused.'}</p>}
    {stale && <p role="alert">{zh ? '版本已变，请重新核对' : 'Version changed. Review again.'}</p>}
    {dirty && <Button variant="ghost" disabled={mutation.isPending} onClick={() => setIntent(undefined)}>{zh ? '放弃本地编辑，读取最新内容' : 'Discard edits and reload'}</Button>}
    {draft && <section className="grid gap-2 rounded border p-2">
      {draft.actions.map((item, index) => <div key={index}>{item.kind === 'release'
        ? <>{item.reports.map(ref => `${ref.reportId} v${ref.reportVersion}`).join('、')} · {item.explanation} · {item.nextStep}
          <p>{item.notify ? (zh ? '需要告知' : 'Notify') : (zh ? '无需告知' : 'No contact')} · {item.needsFollowup ? (zh ? '需要随访' : 'Follow-up') : (zh ? '无需随访' : 'No follow-up')}</p></>
        : item.kind === 'finish' ? <>{zh ? '提请结束' : 'Close'} · {item.resolution} · {item.resolutionNote}</>
          : <>{item.kind === 'recall' ? (zh ? '更正追回' : 'Recall') : item.kind === 'contact' ? (zh ? '告知' : 'Contact')
            : (zh ? '处置' : 'Disposition')} · {item.releaseId} · {item.note}
            {item.kind === 'contact' && <p>{item.contact}</p>}
            {item.kind === 'disposition' && <p>{item.responsibility} {item.acceptedBy}</p>}</>}</div>)}
      {dirty && <p role="alert">{zh ? '有未保存的编辑，请先保存并重新预演。' : 'Save your edits and preview again.'}</p>}
      {draft.revision !== revision ? <p role="alert">{zh ? '版本已变，请重新核对并编辑' : 'Version changed. Review and edit again.'}</p>
        : previewed ? <Button data-agent-confirm="" disabled={disabled || dirty} onClick={() => mutation.mutate({ operation: 'apply' })}>{zh ? '本人签批' : 'Sign'}</Button>
          : <Button data-agent-confirm="" disabled={disabled || dirty} onClick={() => mutation.mutate({ operation: 'preview' })}>{zh ? '预演动作组' : 'Preview'}</Button>}
    </section>}
    {(selected || stale) && <>
      {reports.map(report => <Button key={reportKey(report)} variant="ghost" aria-pressed={report === selected} disabled={dirty || disabled}
        onClick={() => select(reportKey(report))}>{zh ? '编辑' : 'Edit'} · {reportKey(report)}</Button>)}
      <label>{zh ? '结果说明' : 'Explanation'}<Input disabled={mutation.isPending} value={explanation} onChange={event => setIntent({ ...form, explanation: event.target.value })} /></label>
      <label>{zh ? '下一步' : 'Next step'}<Input disabled={mutation.isPending} value={nextStep} onChange={event => setIntent({ ...form, nextStep: event.target.value })} /></label>
      <label><Checkbox disabled={mutation.isPending} checked={notify} onCheckedChange={value => setIntent({ ...form, notify: !!value })} />{zh ? '需要告知' : 'Notify'}</label>
      <label><Checkbox disabled={mutation.isPending} checked={needsFollowup} onCheckedChange={value => setIntent({ ...form, needsFollowup: !!value })} />{zh ? '需要随访' : 'Follow-up'}</label>
      <Button data-agent-confirm="" disabled={disabled || !selected || !explanation.trim() || !nextStep.trim()} onClick={() => selected && edit({ kind: 'release',
        explanation, nextStep, pendingRequestIds, reports: release?.reports ?? [{ reportId: selected.reportId, reportVersion: selected.reportVersion }], notify, needsFollowup })}>{zh ? '保存动作组' : 'Save group'}</Button>
    </>}
    {!!(row.releases?.length || row.recalls?.length || note) && <label>{zh ? '处理记录' : 'Record'}<Input disabled={mutation.isPending} value={note} onChange={event => setIntent({ ...form, note: event.target.value })} /></label>}
    {(acceptedBy || row.releases?.some(item => item.responsibility === 'open')) && <label>{zh ? '承接人' : 'Accepted by'}<Input disabled={mutation.isPending} value={acceptedBy} onChange={event => setIntent({ ...form, acceptedBy: event.target.value })} /></label>}
    {row.recalls?.map(item => <Button data-agent-confirm="" key={item.releaseId} disabled={disabled || !note.trim()}
      onClick={() => edit({ kind: 'recall', releaseId: item.releaseId, note })}>{zh ? '记录追回' : 'Record recall'} · {item.reportId}</Button>)}
    {row.releases?.map(item => <div key={item.releaseId}>{item.explanation} · {item.nextStep}
      {item.notify && !['patient-confirmed', 'phone-verified'].includes(item.contact) && <>
        <p>{zh ? '等待告知' : 'Awaiting notification'}</p>
        <Button data-agent-confirm="" disabled={disabled || !note.trim()} onClick={() => edit({ kind: 'contact', releaseId: item.releaseId, contact: 'phone-verified', note })}>{zh ? '记录电话核实' : 'Verify by phone'}</Button></>}
      {item.responsibility === 'open' && <Button data-agent-confirm="" disabled={disabled || !note.trim()} onClick={() => edit({ kind: 'disposition', releaseId: item.releaseId,
        ...(acceptedBy.trim() ? { responsibility: 'transferred' as const, acceptedBy } : { responsibility: 'resolved' as const }), note })}>
        {acceptedBy.trim() ? (zh ? '记录承接' : 'Record transfer') : (zh ? '记录处置' : 'Record disposition')}</Button>}
    </div>)}
    {row.status === 'action-scheduled' && <Button data-agent-confirm="" disabled={disabled || !note.trim()} onClick={() => edit({ kind: 'finish', resolution: 'followup-encounter-completed', resolutionNote: note })}>{zh ? '复诊完成，提请结束' : 'Propose closure after follow-up'}</Button>}
    {mutation.isError && <p role="alert">{zh ? '操作失败，请核对版本、责任与告知记录。' : 'Check version, responsibility and notification.'}</p>}
  </>
}
