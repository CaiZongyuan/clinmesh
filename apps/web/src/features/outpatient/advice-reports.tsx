import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import type { ReactNode } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { reportRecords, reportStatus, reportStatusLabel } from '../../shell/outpatient-report-records.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface NewAdviceDocument {
  readonly title: string
  readonly version: number
  readonly verify: () => void
}

function AdviceReportCard({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="cm-advice-card has-[>div:empty]:hidden relative shrink-0 overflow-hidden rounded-lg border bg-card px-3 pt-2.5 pb-[11px]">
      <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  )
}

export function AdviceReports({ detail, locale, onRead, onReview, embedded = false }: {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onRead?: ((id: string) => void) | undefined
  onReview?: (() => void) | undefined
  embedded?: boolean | undefined
}) {
  const zh = locale === 'zh-CN'
  const reports = reportRecords(detail, locale).flatMap(record => {
    const status = reportStatus(record, detail)
    return record.request.report && status ? [{ title: record.title, report: record.request.report, status } as const] : []
  })
  if (!reports.length) return null
  const unread = reports.filter(item => item.status === '待查看').length
  const review = unread === 0 && onReview
  const body = (
    <>
      <p className="text-xs text-muted-foreground">
        {zh ? `已更新 · ${unread} 份待查看` : `${unread} unread`}
      </p>
      <ul className="divide-y divide-border/60">
        {reports.map(({ title, report, status }) => (
          <li key={report.diagnosticReportId} className="flex items-start gap-2 py-1.5">
            <div className="min-w-0 flex-1">
              <p role="status" className={cn('text-[13px] font-medium', status === '待查看' ? 'text-warning' : status === '已复核' ? 'text-success' : 'text-info')}>
                {title} · {zh ? `第 ${report.revisionNumber} 版` : `v${report.revisionNumber} · `}{reportStatusLabel(status, locale)}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {zh ? '签发' : 'Issued'} {formatClinicalDateTime(report.issuedAt, locale)}
              </p>
              <p className="line-clamp-2 text-xs text-foreground/85">
                {'impression' in report ? report.impression : 'diagnosis' in report ? report.diagnosis : report.conclusion.trim()}
              </p>
            </div>
            {onRead ? (
              <Button
                size="xs"
                variant="link"
                aria-label={zh ? `阅读本院报告：${title}` : `Read local report: ${title}`}
                onClick={() => onRead(report.diagnosticReportId)}
              >
                {zh ? '阅读' : 'Read'}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {review ? (
        <div className="flex items-center gap-1.5 pt-1 text-xs">
          <span className="font-medium text-foreground">{zh ? '综合评估' : 'Assessment'}</span>
          <span className="text-muted-foreground">{zh ? '待医生判断' : 'Pending clinician judgment'}</span>
          <Button className="ml-auto" size="xs" variant="outline" onClick={review}>
            {zh ? '查看病历建议' : 'Review note'}
          </Button>
        </div>
      ) : null}
    </>
  )
  if (embedded) {
    return (
      <div className="space-y-1">
        <h4 className="m-0 text-xs font-semibold text-muted-foreground">{zh ? '本院报告' : 'Local reports'}</h4>
        {body}
      </div>
    )
  }
  return <AdviceReportCard title={zh ? '本院报告' : 'Local reports'}>{body}</AdviceReportCard>
}
