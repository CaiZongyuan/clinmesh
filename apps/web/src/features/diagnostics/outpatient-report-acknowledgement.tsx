import { Button } from '@clinmesh/ui/components/button'
import { useEffect, useRef } from 'react'
import { newIdempotencyKey } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { OutpatientInvestigationActionContext } from './outpatient-investigation-action-store.ts'
import { reportDraftKey, reportIdentity, reportScope, ReportSelectionLimit, reportSnapshot, type ReportRecord, type ReportRow } from './outpatient-report-reader-store.ts'
import { useOutpatientReportWriter } from './outpatient-report-writer.ts'

type Props = { context: OutpatientInvestigationActionContext; record: ReportRecord; locale: WorkspaceLocale; readOnly: boolean; ready: boolean }
export function OutpatientReportAcknowledgement(props: Props) {
  if (props.context.sameVisitReview) return null
  return <AcknowledgementSession key={reportDraftKey(reportScope(props.context))} {...props} />
}
function AcknowledgementSession({ context, record, locale, readOnly, ready }: Props) {
  const writer = useOutpatientReportWriter(context, readOnly)
  const snapshot = reportSnapshot(record), identity = snapshot && reportIdentity(snapshot)
  const live = useRef({ identity, ready })
  live.current = { identity, ready }
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const ownIntent = writer.draft?.intent?.row.snapshot
  const recoverable = ownIntent?.kind === record.kind && ownIntent.requestId === record.request.id
  const acknowledge = () => {
    if (!snapshot || !ready) return
    const row: ReportRow = { revision: newIdempotencyKey(), snapshot, selected: true }
    const saved = writer.change(value => {
      if (value.rows.length >= 20 && !value.rows.some(old => old.snapshot.kind === record.kind && old.snapshot.requestId === record.request.id)) throw new ReportSelectionLimit()
      return { ...value, rows: [...value.rows.filter(old => old.snapshot.kind !== record.kind || old.snapshot.requestId !== record.request.id), row] }
    })
    if (!saved) return
    void writer.run([row], () => mounted.current && live.current.ready && live.current.identity === identity)
  }
  const zh = locale === 'zh-CN'
  const result = writer.draft?.results.find(item => item.kind === record.kind && item.requestId === record.request.id)
  return <div className="flex flex-wrap items-center gap-2">
    {readOnly || record.request.status !== 'reported' ? null : <Button size="sm" variant="outline" data-agent-confirm={zh ? '确认已阅' : 'Acknowledge report'} disabled={!ready || writer.busy || writer.error || writer.draft?.intent != null} onClick={acknowledge}>{zh ? '确认已阅' : 'Acknowledge report'}</Button>}
    {!recoverable ? null : <Button size="sm" data-agent-confirm={zh ? '恢复原已阅' : 'Recover original acknowledgement'} disabled={writer.busy || writer.error} onClick={() => void writer.run(null, () => mounted.current)}>{zh ? '恢复原已阅' : 'Recover original acknowledgement'}</Button>}
    {writer.message === 'limit' ? <span role="status">{zh ? '最多保留20项，请先移除不需要的报告' : 'Keep at most 20 items. Remove unwanted reports first.'}</span> : null}
    {writer.error ? <span role="alert">{zh ? '待确认清单存储不可用' : 'Pending-list storage unavailable'}</span> : result?.status === 'rejected' ? <span role="alert">{zh ? '报告已变化或无权处理，请重新核对' : 'The report changed or access was denied. Review it again.'}</span> : null}
  </div>
}
