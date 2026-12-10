import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { useId } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { OutpatientInvestigationActions, reportRecords, type OutpatientInvestigationActionContext, type ReportRecord } from '../diagnostics/index.ts'
import { reportRecordId } from './outpatient-report-reader.tsx'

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

/** 首屏阶段：有待阅报告先读报告，全部已阅看已阅清单，没有报告时开单。 */
export function investigationStage(detail: DoctorCaseDetail): 'review' | 'done' | 'order' {
  const statuses = reportRecords(detail, 'zh-CN').map(record => record.request.status)
  return statuses.includes('reported') ? 'review' : statuses.includes('acknowledged') ? 'done' : 'order'
}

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
  const unread = records.filter(record => record.request.status === 'reported').sort(byPriority)
  const reports = [...unread, ...records.filter(record => record.request.status === 'acknowledged').sort(byPriority)]
  const pending = records.filter(record => inFlightStatuses.has(record.request.status))
  const unreadCount = (rank: number) => unread.filter(record => labSeverity(record)?.rank === rank).length
  const critical = unreadCount(0), abnormal = unreadCount(1)
  return <div className="flex min-w-0 flex-col gap-4">
    {reports[0] === undefined ? null : <section aria-labelledby={reportsHeading} className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold" id={reportsHeading}>{unread.length > 0 ? text([`待阅报告 ${unread.length} 份`, `Unread reports: ${unread.length}`]) : text(['报告已全部阅', 'All reports read'])}</h3>
        {critical > 0 ? <Badge variant="destructive">{text([`危急值 ${critical} 份`, `Critical: ${critical}`])}</Badge> : null}
        {abnormal > 0 ? <Badge variant="warning">{text([`异常 ${abnormal} 份`, `Abnormal: ${abnormal}`])}</Badge> : null}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{text(['已阅 ', 'Read '])}{reports.length - unread.length}/{reports.length}</span>
        <Button onClick={() => onRead(reportRecordId(reports[0]!))} size="sm" variant={unread.length > 0 ? 'default' : 'outline'}>
          {unread.length > 0 ? text([`连续阅读报告（${unread.length}）`, `Read reports continuously (${unread.length})`]) : text(['连续阅读报告', 'Read reports continuously'])}
        </Button>
      </div>
      <ul className="divide-y">{reports.map(record => {
        const severity = labSeverity(record), isUnread = record.request.status === 'reported', time = record.request.report?.issuedAt
        const action = isUnread ? text(['阅读', 'Read']) : text(['查看', 'View'])
        return <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2" key={reportRecordId(record)}>
          {isUnread ? null : <Badge variant="outline">{text(['已阅', 'Read'])}</Badge>}
          {severity === undefined ? null : <Badge variant={severity.variant}>{text(severity.label)}</Badge>}
          <span className="min-w-0 font-medium break-words">{record.title}</span>
          <span className="text-xs text-muted-foreground">{text(categoryLabels[record.kind])}</span>
          {time === undefined ? null : <span className="ml-auto text-xs text-muted-foreground tabular-nums">{text(['报告 ', 'Reported '])}{formatClinicalDateTime(time, locale)}</span>}
          <Button aria-label={`${action}${text(['：', ': '])}${record.title}`} onClick={() => onRead(reportRecordId(record))} size="sm" variant={isUnread ? 'outline' : 'ghost'}>{action}</Button>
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
