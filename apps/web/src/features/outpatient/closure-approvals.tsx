import type { SessionContext } from '@clinmesh/contracts/his'
import { closureCommandResponseSchema, closureListResponseSchema, type closureActionsSchema } from '@clinmesh/contracts/longitudinal-care'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { z } from 'zod'
import { apiGet } from '../../shell/api-client.ts'
import { hasPendingClosureAction, useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { WorkspaceHeaderActions } from '../../shell/workspace-card-layout.tsx'

type Closure = z.infer<typeof closureListResponseSchema>['closures'][number]
type Actions = z.infer<typeof closureActionsSchema>
const path = '/api/his/v1/longitudinal/closures'

function available(row: Closure) {
  return row.reports.filter(report => report.reviewedByMe && !report.superseded && !report.pendingReview
    && !row.releases?.some(item => item.reports.some(ref => ref.reportId === report.reportId && ref.reportVersion === report.reportVersion)))
}

export function ClosureApprovals({ scope, role, zh, session }: { scope: readonly unknown[]; role: string; zh: boolean; session: SessionContext }) {
  const [selected, select] = useState<string>()
  const query = useQuery({ queryKey: [...scope, 'approvals'], retry: false, gcTime: 0, refetchInterval: 30000,
    queryFn: ({ signal }) => apiGet(path, closureListResponseSchema, signal, { practitionerRoleId: role }) })
  const rows = query.data?.closures.filter(row => row.changeset && (row.closureId === selected
    || row.changeset.draft || row.recalls?.length || row.releases?.length || available(row).length)
    || hasPendingClosureAction(session, row.patientId, row.closureId)) ?? []
  if (!rows.length) return null
  const title = zh ? '闭环签批' : 'Closure approval'
  const current = rows.find(row => row.closureId === selected)
  const buttons = rows.map(row => <Button variant="ghost" size="sm" key={row.closureId} onClick={() => select(row.closureId)}
    aria-label={`${title} · ${row.patientId} · ${row.closureId}`}>
    {title} · {row.patientId} · {row.kind} · {row.recalls?.length ? (zh ? '待追回' : 'Recall') : row.status} · {row.closureId}
  </Button>)
  return <>
    <WorkspaceHeaderActions><Button variant="ghost" size="sm" onClick={() => select(rows.length === 1 ? rows[0]!.closureId : '')}>{title} {rows.length}</Button></WorkspaceHeaderActions>
    <section data-agent-hidden="" aria-label={zh ? '待签批闭环' : 'Pending closures'} className="flex max-h-32 flex-col overflow-auto">{buttons}</section>
    {selected !== undefined && <Dialog open onOpenChange={open => { if (!open) select(undefined) }}>
      <DialogContent data-agent-hidden="" className="max-h-[80vh] overflow-auto wrap-anywhere">
        <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{current ? `${current.patientId} · ${current.kind} · ${current.closureId}` : title}</DialogDescription></DialogHeader>
        {current ? <Editor key={current.closureId} row={current} zh={zh} session={session} unavailable={query.isError}
          refresh={async () => { await query.refetch() }} /> : buttons}
      </DialogContent>
    </Dialog>}
  </>
}

function Editor({ row, session, zh, refresh, unavailable }: { row: Closure; session: SessionContext; zh: boolean; refresh: () => Promise<void>; unavailable: boolean }) {
  const { revision, patientId, closureId, pendingRequestIds } = row
  const { changesetId, rev, draft, previewed } = row.changeset ?? {}
  const reports = available(row)
  const [selection, select] = useState<string>()
  const reportKey = (report: { reportId: string; reportVersion: number }) => `${report.reportId} v${report.reportVersion}`
  const selected = reports.find(report => reportKey(report) === selection) ?? reports[0]
  const [removed, setRemoved] = useState<number[]>([])
  const actions = draft?.actions.filter((_, index) => !removed.includes(index)) ?? []
  const invalid = (item: Actions[number]) => {
    if (item.kind === 'release') return item.reports.some(ref => !reports.some(report => reportKey(report) === reportKey(ref)))
    if (item.kind === 'finish') return false
    if (item.kind === 'recall') return !row.recalls?.some(entry => entry.releaseId === item.releaseId)
    return !row.releases?.some(entry => entry.releaseId === item.releaseId && (item.kind === 'disposition'
      ? entry.responsibility === 'open' : entry.notify && !['phone-verified', 'patient-confirmed'].includes(entry.contact)))
  }
  const saved = actions.find(item => item.kind === 'release' && selected && item.reports.some(ref => reportKey(ref) === reportKey(selected)))
  const release = saved?.kind === 'release' ? saved : undefined
  const base = JSON.stringify([changesetId, rev, revision])
  const initial = { explanation: release?.explanation ?? '', nextStep: release?.nextStep ?? '',
    notify: release?.notify ?? true, needsFollowup: release?.needsFollowup ?? false }
  const [forms, setForms] = useState<Record<string, typeof initial>>({})
  const [records, setRecords] = useState<Record<string, { note: string; acceptedBy: string }>>({})
  const [original, setOriginal] = useState<string>()
  const formKey = selected ? reportKey(selected) : ''
  const dirty = Object.keys(forms).length > 0 || Object.keys(records).length > 0 || removed.length > 0
  const stale = dirty && original !== base
  const form = forms[formKey] ?? initial
  const { explanation, nextStep, notify, needsFollowup } = form
  function setIntent(value: typeof initial) {
    if (!dirty) setOriginal(base)
    setForms({ ...forms, [formKey]: value })
  }
  const submitted = useRef<string | undefined>(undefined)
  const { pending, blocked, storageFailure, mutation } = useInpatientWriteIntent(session, async (command, response) => {
    if (!command.operation.startsWith('longitudinal.action.') || !('closureId' in command.input) || command.input.closureId !== closureId) return
    const { data } = closureCommandResponseSchema.parse(response)
    if (data.closureId !== closureId) return
    if (command.operation === 'longitudinal.action.edit') {
      const field = submitted.current
      setOriginal(JSON.stringify([command.input.changesetId, data.rev, data.revision]))
      setRemoved([])
      setForms(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== field)))
      setRecords(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== field)))
    }
    await refresh()
  }, { patientId, closureId })
  const recovery = <>
    {storageFailure && <p role="alert">{zh ? '无法读取原请求，暂停签批' : 'Original request unavailable'}</p>}
    {mutation.isError && <p role="alert">{zh ? '操作失败，请核对版本、责任与告知记录。' : 'Check version, responsibility and notification.'}</p>}
    {pending && <Button data-agent-confirm="" disabled={mutation.isPending} onClick={() => mutation.mutate(undefined, { onError: refresh })}>
      {zh ? '恢复原回执' : 'Recover original receipt'}</Button>}
  </>
  if (!row.changeset) return recovery
  const target = { closureId, patientId, revision, changesetId: row.changeset.changesetId, rev: row.changeset.rev }
  function save(actions: Actions, field?: string) {
    submitted.current = field
    mutation.mutate({ operation: 'longitudinal.action.edit', input: { ...target, actions } }, { onError: refresh })
  }
  const edit = (action: Actions[number]) => {
    const group = [...actions]
    const index = group.findIndex(item => action.kind === 'release' ? item === release : item.kind === action.kind
      && (action.kind === 'finish' || ('releaseId' in item && item.releaseId === action.releaseId)))
    if (index >= 0) group[index] = action
    else group.splice(group.at(-1)?.kind === 'finish' ? group.length - 1 : group.length, 0, action)
    const field = action.kind === 'release' ? formKey : action.kind === 'finish' ? 'finish' : `${action.kind}/${action.releaseId}`
    save(group, field)
  }
  const disabled = blocked || stale || unavailable
  function record(kind: 'contact' | 'disposition' | 'recall' | 'finish', releaseId = '') {
    const field = kind === 'finish' ? kind : `${kind}/${releaseId}`
    const values = records[field] ?? { note: '', acceptedBy: '' }
    const { note, acceptedBy } = values
    const suffix = releaseId ? ` · ${releaseId}` : ''
    function change(update: Partial<typeof values>) {
      if (!dirty) setOriginal(base)
      setRecords({ ...records, [field]: { ...values, ...update } })
    }
    const label = kind === 'contact' ? (zh ? '记录电话核实' : 'Verify by phone') : kind === 'recall' ? (zh ? '记录追回' : 'Record recall')
      : kind === 'finish' ? (zh ? '复诊完成，提请结束' : 'Propose closure after follow-up')
        : acceptedBy.trim() ? (zh ? '记录承接' : 'Record transfer') : (zh ? '记录处置' : 'Record disposition')
    function submit() {
      if (kind === 'contact') edit({ kind, releaseId, contact: 'phone-verified', note })
      else if (kind === 'recall') edit({ kind, releaseId, note })
      else if (kind === 'finish') edit({ kind, resolution: 'followup-encounter-completed', resolutionNote: note })
      else edit({ kind, releaseId, note, ...(acceptedBy.trim() ? { responsibility: 'transferred' as const, acceptedBy } : { responsibility: 'resolved' as const }) })
    }
    return <>
      <label>{kind === 'contact' ? (zh ? '告知记录' : 'Contact record') : (zh ? '处理记录' : 'Record')}{suffix}
        <Input disabled={disabled} value={note} onChange={event => change({ note: event.target.value })} /></label>
      {kind === 'disposition' && <label>{zh ? '承接人' : 'Accepted by'}{suffix}
        <Input disabled={disabled} value={acceptedBy} onChange={event => change({ acceptedBy: event.target.value })} /></label>}
      <Button data-agent-confirm="" disabled={disabled || !note.trim()} onClick={submit}>{label}{suffix}</Button>
    </>
  }
  return <>
    <p>{zh ? '待回申请' : 'Outstanding orders'} · {pendingRequestIds.join('、') || '0'}</p>
    {unavailable && <p role="alert">{zh ? '刷新失败，暂停签批' : 'Refresh failed. Signing paused.'}</p>}
    {stale && <>
      <p role="alert">{zh ? '版本已变，请重新核对' : 'Version changed. Review again.'}</p>
      {Object.entries(forms).map(([key, value]) => <div key={key}>{key}
        <Input disabled aria-label={zh ? '结果说明' : 'Explanation'} value={value.explanation} />
        <Input disabled aria-label={zh ? '下一步' : 'Next step'} value={value.nextStep} />
      </div>)}
      {Object.entries(records).map(([key, value]) => <p key={key}>{key} · {value.note} {value.acceptedBy}</p>)}
    </>}
    {dirty && <Button variant="ghost" disabled={blocked} onClick={() => { setForms({}); setRecords({}); setRemoved([]) }}>{zh ? '放弃本地编辑，读取最新内容' : 'Discard edits and reload'}</Button>}
    {draft && <section className="grid gap-2 rounded border p-2">
      {draft.actions.map((item, index) => removed.includes(index) ? null : <div key={index}>
        {invalid(item) && <Button data-agent-confirm="" disabled={disabled} onClick={() => {
          if (!dirty) setOriginal(base)
          setRemoved([...removed, index])
        }}>{zh ? '移除失效动作' : 'Remove invalid action'} · {item.kind === 'release' ? item.reports.map(reportKey).join('、') : 'releaseId' in item ? item.releaseId : item.kind}</Button>}
        {item.kind === 'release'
        ? <>{item.reports.map(ref => `${ref.reportId} v${ref.reportVersion}`).join('、')} · {item.explanation} · {item.nextStep}
          <p>{item.notify ? (zh ? '需要告知' : 'Notify') : (zh ? '无需告知' : 'No contact')} · {item.needsFollowup ? (zh ? '需要随访' : 'Follow-up') : (zh ? '无需随访' : 'No follow-up')}</p></>
        : item.kind === 'finish' ? <>{zh ? '提请结束' : 'Close'} · {item.resolution} · {item.resolutionNote}</>
          : <>{item.kind === 'recall' ? (zh ? '更正追回' : 'Recall') : item.kind === 'contact' ? (zh ? '告知' : 'Contact')
            : (zh ? '处置' : 'Disposition')} · {item.releaseId} · {item.note}
            {item.kind === 'contact' && <p>{item.contact}</p>}
            {item.kind === 'disposition' && <p>{item.responsibility} {item.acceptedBy}</p>}</>}</div>)}
      {dirty && <p role="alert">{zh ? '有未保存的编辑，请先保存并重新预演。' : 'Save your edits and preview again.'}</p>}
      {removed.length > 0 && actions.length > 0 && <Button data-agent-confirm="" disabled={disabled || actions.some(invalid)}
        onClick={() => save(actions)}>{zh ? '保存剩余动作' : 'Save remaining actions'}</Button>}
      {draft.revision !== revision || actions.some(invalid) ? <p role="alert">{zh ? '版本已变，请重新核对并编辑' : 'Version changed. Review and edit again.'}</p>
        : previewed ? <Button data-agent-confirm="" disabled={disabled || dirty} onClick={() => mutation.mutate({ operation: 'longitudinal.action.apply', input: target }, { onError: refresh })}>{zh ? '本人签批' : 'Sign'}</Button>
          : <Button data-agent-confirm="" disabled={disabled || dirty} onClick={() => mutation.mutate({ operation: 'longitudinal.action.preview', input: target }, { onError: refresh })}>{zh ? '预演动作组' : 'Preview'}</Button>}
    </section>}
    {(selected || stale) && <>
      {reports.map(report => <Button key={reportKey(report)} variant="ghost" aria-pressed={report === selected} disabled={disabled}
        onClick={() => select(reportKey(report))}>{zh ? '编辑' : 'Edit'} · {reportKey(report)}</Button>)}
      {!stale && <>
        <label>{zh ? '结果说明' : 'Explanation'}<Input disabled={disabled} value={explanation} onChange={event => setIntent({ ...form, explanation: event.target.value })} /></label>
        <label>{zh ? '下一步' : 'Next step'}<Input disabled={disabled} value={nextStep} onChange={event => setIntent({ ...form, nextStep: event.target.value })} /></label>
        <label><Checkbox disabled={disabled} checked={notify} onCheckedChange={value => setIntent({ ...form, notify: !!value })} />{zh ? '需要告知' : 'Notify'}</label>
        <label><Checkbox disabled={disabled} checked={needsFollowup} onCheckedChange={value => setIntent({ ...form, needsFollowup: !!value })} />{zh ? '需要随访' : 'Follow-up'}</label>
      </>}
      <Button data-agent-confirm="" disabled={disabled || !selected || !explanation.trim() || !nextStep.trim()} onClick={() => selected && edit({ kind: 'release',
        explanation, nextStep, pendingRequestIds, reports: release?.reports ?? [{ reportId: selected.reportId, reportVersion: selected.reportVersion }], notify, needsFollowup })}>{zh ? '保存动作组' : 'Save group'}</Button>
    </>}
    {row.recalls?.map(item => <div key={item.releaseId}>{reportKey(item)}{record('recall', item.releaseId)}</div>)}
    {row.releases?.map(item => <div key={item.releaseId}>{item.explanation} · {item.nextStep}
      {item.notify && !['patient-confirmed', 'phone-verified'].includes(item.contact) && <>
        <p>{zh ? '等待告知' : 'Awaiting notification'}</p>
        {record('contact', item.releaseId)}</>}
      {item.responsibility === 'open' && record('disposition', item.releaseId)}
    </div>)}
    {row.status === 'action-scheduled' && record('finish')}
    {recovery}
  </>
}
