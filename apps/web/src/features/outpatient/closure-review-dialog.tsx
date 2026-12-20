import { ReportPreview } from './outpatient-report-reader.tsx'
import { type ClosureItemTarget, closureReadResponseSchema, reviewResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { apiGet, apiMutation } from '../../shell/api-client.ts'

export function ClosureReviewDialog({ target, role, scope, zh, close }: {
  target: ClosureItemTarget
  role: string
  scope: readonly unknown[]
  zh: boolean
  close: () => void
}) {
  const { closureId, reportId, reportVersion } = target
  const client = useQueryClient()
  const [ready, setReady] = useState(false)
  const path = '/api/his/v1/longitudinal/closures/' + encodeURIComponent(closureId)
  const [key] = useState(() => crypto.randomUUID())
  const query = useQuery({
    queryKey: [...scope, 'report', target], retry: false, gcTime: 0,
    queryFn: ({ signal }) => apiGet(path, closureReadResponseSchema, signal, { practitionerRoleId: role }),
  })
  const closure = query.data?.closure
  const report = closure?.reviewTasks.find(r => r.reportId === reportId && r.reportVersion === reportVersion)
  const review = useMutation({
    mutationFn: (patientId: string) => apiMutation(path + '/actions/review', reviewResponseSchema, {
      expectedVersions: { [`DiagnosticReport/${reportId}`]: String(reportVersion) },
      input: { patientId, reportId, reportVersion: reportVersion },
    }, { idempotencyKey: key, practitionerRoleId: role }),
    onSuccess: async () => {
      const queryKey = [...scope, 'approvals']
      await client.cancelQueries({ queryKey })
      await client.invalidateQueries({ queryKey })
      close()
    },
    onError: () => { void query.refetch() },
  })
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent data-agent-hidden="" className="max-h-[80vh] overflow-auto wrap-anywhere">
      <DialogHeader>
        <DialogTitle>{zh ? '报告复核' : 'Review report'} · {report?.title}</DialogTitle>
        <DialogDescription>{reportId} · v{reportVersion}</DialogDescription>
      </DialogHeader>
      {query.isPending ? (zh ? '读取中…' : 'Loading…')
        : query.isError || closure?.closureId !== closureId || !closure || !report
          ? (zh ? '该版本已失效或无法读取，请刷新列表。' : 'Report unavailable. Refresh your tasks.')
          : <>
            <p>{zh ? '患者' : 'Patient'} {closure.patientId} · {report.reportStatus}</p>
            {report.localReport ? <ReportPreview record={{ title: report.title ?? reportId, request: { report: report.localReport } }}
              locale={zh ? 'zh-CN' : 'en-US'} onReady={setReady} /> : <>
            <p className="whitespace-pre-wrap">{report.conclusion}</p>
            {report.findings?.map((line, index) => <p key={index}>{line}</p>)}</>}
            <p className="text-muted-foreground">{zh ? '待回申请' : 'Outstanding orders'} {closure.pendingRequestIds.length}</p>
            {review.isError && <p role="alert">{zh ? '核对失败，请检查岗位与报告版本。' : 'Review failed. Check role and version.'}</p>}
            <Button data-agent-confirm="" disabled={(!!report.localReport && !ready) || review.isPending || query.isFetching}
              onClick={() => review.mutate(closure.patientId)}>{zh ? '确认本人已核对' : 'Confirm my review'}</Button>
          </>}
    </DialogContent>
  </Dialog>
}
