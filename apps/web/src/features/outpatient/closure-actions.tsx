import { listExternalReportReceiptsResponseSchema } from '@clinmesh/contracts/external-reports'
import type { SessionContext } from '@clinmesh/contracts/his'
import { closureListResponseSchema, closurePrioritySchema } from '@clinmesh/contracts/longitudinal-care'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { apiGet } from '../../shell/api-client.ts'
import { isHighRiskWriteOperation, useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'

type Props = {
  patientId: string
  encounterId: string
  session: SessionContext
  locale: WorkspaceLocale
  completedCaseId?: string
  requests: Array<{ serviceRequestId: string; report?: { diagnosticReportId: string; diagnosticReportVersion: string } | undefined }>
}

export function ClosureActions(props: Props) {
  const enabled = useModuleEnabled('longitudinal-care', props.session)
  const [open, setOpen] = useState(false)
  if (!enabled) return null
  const title = props.locale === 'zh-CN' ? '检查结果闭环' : 'Result follow-up'
  return <>
    <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>{title}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85svh] overflow-y-auto">
        <DialogHeader><DialogTitle>{title}</DialogTitle>
          <DialogDescription>{props.locale === 'zh-CN' ? '核对患者和报告版本后办理。' : 'Verify patient and report version before proceeding.'}</DialogDescription>
        </DialogHeader>
        {open && <ClosurePanel key={JSON.stringify([props.session.user.id, props.session.actor, props.patientId, props.encounterId])} {...props} />}
      </DialogContent>
    </Dialog>
  </>
}

function ClosurePanel({ patientId, encounterId, locale, session, completedCaseId, requests }: Props) {
  const client = useQueryClient()
  const zh = locale === 'zh-CN'
  const actor = session.actor
  const doctorScope = [actor.workspaceId, actor.epoch, actor.actorId, actor.practitionerRoleId]
  const scope = ['diagnostic-closures', ...doctorScope, patientId]
  const filter = new URLSearchParams({ patientId })
  const base = '/api/his/v1/longitudinal/closures'
  const evidence = useModuleEnabled('clinical-evidence', session)
  const rows = useQuery({ queryKey: [...scope, 'list'], retry: false,
    queryFn: ({ signal }) => apiGet(`${base}?${filter}`, closureListResponseSchema, signal) })
  const orphans = useQuery({ queryKey: [...scope, 'orphans'], enabled: evidence, retry: false,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/evidence/external-reports?${filter}&orphanOnly=true`, listExternalReportReceiptsResponseSchema, signal) })
  const [priority, setPriority] = useState(() => closurePrioritySchema.parse('routine'))
  const { mutation: action, pending, blocked, storageFailure } = useInpatientWriteIntent(session, async command => {
    if (!command.operation.startsWith('longitudinal.closure.') || !('patientId' in command.input) || command.input.patientId !== patientId) return
    const refresh = [client.invalidateQueries({ queryKey: scope })]
    if (command.operation === 'longitudinal.closure.return-visit') {
      refresh.push(client.invalidateQueries({ queryKey: ['doctor-queue', ...doctorScope] }),
        client.invalidateQueries({ queryKey: ['doctor-completed-case', ...doctorScope, completedCaseId], exact: true }))
    }
    await Promise.all(refresh)
  }, { patientId, encounterId })
  const returned = action.data?.command.operation === 'longitudinal.closure.return-visit'
  const error = storageFailure ?? action.error ?? rows.error ?? orphans.error
  const closures = rows.data?.closures.filter(row => row.patientId === patientId && (row.originEncounterId === encounterId || !row.originEncounterId)
    && row.ownerRoleId === actor.practitionerRoleId && row.status !== 'cancelled' && row.status !== 'closed') ?? []
  const origin = closures.find(row => row.originEncounterId === encounterId)
  const linked = new Set(rows.data?.closures.flatMap(row => row.reports.map(report => `${report.reportId}/${report.reportVersion}`)))
  return <div data-agent-hidden="" className="grid gap-3 text-sm">
    {error && <p role="alert">{getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))}</p>}
    {pending && !action.isPending && <Button type="button" data-agent-confirm={isHighRiskWriteOperation(pending.command.operation) ? (zh ? '恢复外送签发' : 'Recover external order') : undefined}
      onClick={() => action.mutate(undefined)}>{zh ? '恢复原闭环操作' : 'Recover original action'}</Button>}
    {action.isSuccess && <p role="status">{returned
      ? zh ? '已建回诊病例，请在接诊队列查看。' : 'Return visit created in your active queue.'
      : zh ? '已登记追踪。' : 'Tracking recorded.'}</p>}
    {completedCaseId && origin && <Button type="button" disabled={blocked || returned}
      onClick={() => action.mutate({ operation: 'longitudinal.closure.return-visit', input: { patientId, closureId: origin.closureId } })}>
      {zh ? '72 小时免收回诊' : 'Fee-waived return within 72 hours'}</Button>}
    {orphans.data?.items.map(receipt => <Button variant="outline" key={receipt.receiptId} disabled={blocked}
      onClick={() => action.mutate({ operation: 'longitudinal.closure.claim-orphan', input: { patientId, receiptId: receipt.receiptId } })}>
      {zh ? '认领报告' : 'Claim report'} {receipt.fillerReportNo} · v{receipt.diagnosticReportVersion}</Button>)}
    <WorkspaceSelect id="closure-priority" ariaLabel={zh ? '处置优先级' : 'Priority'} value={priority} onValueChange={value => value && setPriority(closurePrioritySchema.parse(value))}
      items={[{ label: zh ? '常规' : 'Routine', value: 'routine' }, { label: zh ? '高 · 当日' : 'High · today', value: 'high' }, { label: zh ? '急 · 两小时' : 'Urgent · 2h', value: 'urgent' }]} />
    {rows.isSuccess && requests.map(({ serviceRequestId, report }) => {
      if (!report || linked.has(`${report.diagnosticReportId}/${report.diagnosticReportVersion}`)) return null
      const reportId = report.diagnosticReportId
      const reportVersion = Number(report.diagnosticReportVersion)
      return <div key={serviceRequestId} className="break-all">{reportId} · v{reportVersion}{' '}
        <Button size="sm" variant="outline" disabled={blocked} onClick={() => action.mutate({ operation: 'longitudinal.closure.abnormal-followup',
          input: { patientId, serviceRequestId, reportId, reportVersion, priority } })}>{zh ? '异常随访' : 'Follow up'}</Button>
      </div>
    })}
    {closures.map(row => <div key={row.closureId} className="grid gap-1 border-t pt-2">
      <p>{zh ? '待回申请' : 'Pending orders'} {row.pendingRequestIds.length} · {zh ? '报告' : 'Reports'} {row.reports.length}</p>
      {row.dueAt && <p>{zh ? '截止' : 'Due'} {new Date(row.dueAt).toLocaleString(locale, { timeZone: 'Asia/Shanghai' })}</p>}
      {row.reports.map(report => <div key={`${report.reportId}-${report.reportVersion}`} className="break-all">
        {report.reportId} · v{report.reportVersion}{' '}
        {row.kind !== 'abnormal-followup' && !report.superseded && ['final', 'amended', 'corrected'].includes(report.reportStatus) && <Button size="sm" variant="outline" disabled={blocked}
          onClick={() => action.mutate({ operation: 'longitudinal.closure.abnormal-followup', input: { patientId, closureId: row.closureId, reportId: report.reportId, reportVersion: report.reportVersion, priority } })}>
          {zh ? '异常随访' : 'Follow up'}</Button>}
      </div>)}
    </div>)}
    {!completedCaseId && <form className="grid gap-2" onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      action.mutate({ operation: 'longitudinal.closure.issue-external', input: { patientId, encounterId, priority,
        placerOrderNo: String(data.get('number')), performer: String(data.get('performer')), service: String(data.get('service')) } })
    }}>
      <label>{zh ? '外送申请单号' : 'Order number'}<Input name="number" required maxLength={128} /></label>
      <label>{zh ? '院外执行机构' : 'External provider'}<Input name="performer" required maxLength={200} /></label>
      <label>{zh ? '检查或操作' : 'Examination or procedure'}<Input name="service" required maxLength={200} /></label>
      <Button type="submit" data-agent-confirm={zh ? '签发外送申请' : 'Issue external order'} disabled={blocked}>{zh ? '签发外送申请' : 'Issue external order'}</Button>
    </form>}
  </div>
}
