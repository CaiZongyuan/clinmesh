import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { useId } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { reportRecordId, reportRecords, reportStatus, reportStatusLabel, type ReportRecord } from '../../shell/outpatient-report-records.ts'
export { investigationStage } from '../../shell/outpatient-report-records.ts'
import { OutpatientInvestigationActions, type OutpatientInvestigationActionContext } from '../diagnostics/index.ts'

const kinds = ['laboratory', 'imaging', 'pathology', 'examination'] as const
const categoryLabels = { laboratory: ['检验', 'Laboratory'], imaging: ['放射检查', 'Radiology'], pathology: ['病理会诊', 'Pathology'], examination: ['功能检查', 'Functional examination'] } as const
const inFlightStatuses = new Set(['issued', 'accepted', 'in-progress', 'generation-failed'])

interface Severity { rank: number; label: [string, string]; variant: 'destructive' | 'warning' | 'success' }
/** 只有检验报告带结构化异常字段，放射、病理会诊与功能检查报告不标轻重。 */
function labSeverity(record: ReportRecord): Severity | undefined {
  const report = record.request.report
  if (record.kind !== 'laboratory' || report === undefined || !('results' in report)) return undefined
  if (report.results.some(result => 'critical' in result && result.critical === true)) return { rank: 0, label: ['危急值', 'Critical'], variant: 'destructive' }
  const abnormal = report.results.filter(result => result.interpretation !== 'normal').length
  return abnormal > 0 ? { rank: 1, label: [`异常 ${abnormal} 项`, `Abnormal results: ${abnormal}`], variant: 'warning' } : { rank: 2, label: ['未见异常', 'No abnormality'], variant: 'success' }
}
const issuedAt = (record: ReportRecord) => Date.parse(record.request.report?.issuedAt ?? '')
const byPriority = (a: ReportRecord, b: ReportRecord) => (labSeverity(a)?.rank ?? 3) - (labSeverity(b)?.rank ?? 3) || issuedAt(a) - issuedAt(b)

export function InvestigationOverview({ context, detail, locale, onRead, readOnly }: {
  context: OutpatientInvestigationActionContext
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onRead: (recordId: string) => void
  readOnly: boolean
}) {
  const text = (value: readonly [string, string]) => value[locale === 'zh-CN' ? 0 : 1]
  const reportsHeading = useId(), pendingHeading = useId()
  const records = reportRecords(detail, locale)
  const unread = records.filter(record => reportStatus(record, detail) === '待查看').sort(byPriority)
  const reports = [...unread, ...records.filter(record => reportStatus(record, detail) === '已查看待复核').sort(byPriority),
    ...records.filter(record => reportStatus(record, detail) === '已复核').sort(byPriority)]
  const pending = records.filter(record => inFlightStatuses.has(record.request.status))
  const unreadCount = (rank: number) => unread.filter(record => labSeverity(record)?.rank === rank).length
  const critical = unreadCount(0), abnormal = unreadCount(1)
  return <div className="flex min-w-0 flex-col gap-4">
    {reports[0] === undefined ? null : <section aria-labelledby={reportsHeading} className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold" id={reportsHeading}>{text([`报告 ${reports.length} 份 · 待查看 ${unread.length}`, `Reports ${reports.length} · Unread ${unread.length}`])}</h3>
        {critical > 0 ? <Badge variant="destructive">{text([`危急值 ${critical} 份`, `Critical: ${critical}`])}</Badge> : null}
        {abnormal > 0 ? <Badge variant="warning">{text([`异常 ${abnormal} 份`, `Abnormal: ${abnormal}`])}</Badge> : null}
      </div>
      <ul className="divide-y">{reports.map(record => {
        const severity = labSeverity(record)
        const status = reportStatus(record, detail)!
        const isUnread = status === '待查看'
        const action = text(['阅读', 'Read'])
        return <li className="flex min-w-0 items-center gap-3 py-2" key={reportRecordId(record)}>
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="min-w-0 font-medium break-words">{record.title}</span>
            {severity && <span className={severity.rank === 0 ? 'text-xs text-destructive' : severity.rank === 1 ? 'text-xs text-warning' : 'text-xs text-muted-foreground'}>{text(severity.label)}</span>}
            <span className="text-xs text-muted-foreground">{text(categoryLabels[record.kind])} · {locale === 'zh-CN' ? '签发' : 'Issued'} {formatClinicalDateTime(record.request.report!.issuedAt, locale)}</span>
          </div>
          <Badge variant={isUnread ? 'warning' : record.request.report?.acknowledgement ? 'success' : 'info'}>
            {reportStatusLabel(status, locale)}
          </Badge>
          <Button aria-label={`${action}${text(['：', ': '])}${record.title}`} onClick={() => onRead(reportRecordId(record))} size="sm" variant="outline">{action}</Button>
        </li>
      })}</ul>
    </section>}
    {/* 未完成行为空时仍挂载，取消或重试结果待查明时可在此恢复。 */}
    <section aria-labelledby={pending.length > 0 ? pendingHeading : undefined} className="flex min-w-0 flex-col gap-1 empty:hidden">
      {pending.length === 0 ? null : <h3 className="text-sm font-semibold" id={pendingHeading}>{text([`未完成 ${pending.length} 项`, `Not completed: ${pending.length}`])}</h3>}
      {kinds.map(kind => <OutpatientInvestigationActions category={text(categoryLabels[kind])} context={context} key={kind} kind={kind} locale={locale} readOnly={readOnly}
        records={pending.filter(record => record.kind === kind).map(({ request, title }) => ({ request, title }))} />)}
    </section>
  </div>
}
