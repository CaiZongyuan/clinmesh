import type { DoctorCaseDetail, LaboratoryReport } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import type { ReactNode } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { reportRecords, reportResultHighlights, reportStatus, reportStatusLabel } from '../../shell/outpatient-report-records.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ADVICE_LINK_BUTTON_CLASS, AdviceDone, AdviceItem } from './advice-row.tsx'
import { normalizeResultText } from './outpatient-advice-overview-model.ts'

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

function resultValueText(result: LaboratoryReport['results'][number], zh: boolean): string {
  if (typeof result.value === 'boolean') return result.value ? (zh ? '阳性' : 'Positive') : (zh ? '阴性' : 'Negative')
  if (typeof result.value === 'object') return result.value.display
  return 'unit' in result ? `${result.value} ${result.unit.display}` : String(result.value)
}

export function AdviceReports({ detail, locale, onRead, onReview, embedded = false, abnormalValues = [] }: {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onRead?: ((id: string) => void) | undefined
  onReview?: (() => void) | undefined
  embedded?: boolean | undefined
  /** 建议依据中已判定为异常的结果原文，用于标出异常结论。 */
  abnormalValues?: readonly string[] | undefined
}) {
  const zh = locale === 'zh-CN'
  const reports = reportRecords(detail, locale).flatMap(record => {
    const status = reportStatus(record, detail)
    return record.request.report && status ? [{ title: record.title, report: record.request.report, status } as const] : []
  })
  if (!reports.length) return null
  const unread = reports.filter(item => item.status === '待查看').length
  const review = unread === 0 && onReview
  const conclusion = (report: (typeof reports)[number]['report']) =>
    'impression' in report ? report.impression : 'diagnosis' in report ? report.diagnosis : report.conclusion.trim()
  const resultLine = ({ report, title }: (typeof reports)[number]): ReactNode => {
    const text = conclusion(report)
    if ('specimenId' in report) {
      const { abnormal, critical, moreAbnormal, shown } = reportResultHighlights(report.results)
      if (shown.length === 0) return text
      return (
        <>
          <span className={cn('tabular-nums', abnormal ? 'text-destructive' : 'text-foreground/85')}>
            {shown.map(result => `${result.display === title ? '' : `${result.display} `}${resultValueText(result, zh)}`).join('；')}
          </span>
          {moreAbnormal > 0 ? (zh ? `，另 ${moreAbnormal} 项异常` : `, +${moreAbnormal} abnormal`) : ''}
          {critical ? (zh ? ' · 危急值' : ' · Critical') : abnormal ? (zh ? ' · 异常' : ' · Abnormal') : (zh ? ' · 正常' : ' · Normal')}
        </>
      )
    }
    const abnormal = abnormalValues.some(value => normalizeResultText(value) === normalizeResultText(text))
    return <><span className={abnormal ? 'text-destructive' : 'text-foreground/85'}>{text}</span>{abnormal ? (zh ? ' · 异常' : ' · Abnormal') : null}</>
  }
  if (embedded) {
    return (
      <>
        {reports.map(item => {
          const { title, report, status } = item
          const isUnread = status === '待查看'
          return (
            <AdviceItem
              aside={(
                <>
                  <span role="status">
                    {isUnread
                      ? <span className="text-warning">{reportStatusLabel(status, locale)}</span>
                      : <AdviceDone>{reportStatusLabel(status, locale)}</AdviceDone>}
                  </span>
                  {onRead ? (
                    <Button
                      aria-label={zh ? `阅读本院报告：${title}` : `Read local report: ${title}`}
                      className={ADVICE_LINK_BUTTON_CLASS}
                      onClick={() => onRead(report.diagnosticReportId)}
                      size="xs"
                      variant="link"
                    >
                      {isUnread ? (zh ? '阅读' : 'Read') : (zh ? '重看' : 'Reread')}
                    </Button>
                  ) : null}
                </>
              )}
              key={report.diagnosticReportId}
              title={title}
            >
              <p className="m-0 line-clamp-2">
                {report.revisionNumber > 1 ? (zh ? `第 ${report.revisionNumber} 版 · ` : `v${report.revisionNumber} · `) : ''}
                {resultLine(item)}
              </p>
            </AdviceItem>
          )
        })}
        {review ? (
          <AdviceItem
            aside={<Button className={ADVICE_LINK_BUTTON_CLASS} onClick={review} size="xs" variant="link">{zh ? '查看病历建议' : 'Review note'}</Button>}
            title={<>{zh ? '综合评估' : 'Assessment'} <span className="text-xs text-muted-foreground">{zh ? '待医生判断' : 'Pending clinician judgment'}</span></>}
          />
        ) : null}
      </>
    )
  }
  return (
    <AdviceReportCard title={zh ? '本院报告' : 'Local reports'}>
      <p className="text-xs text-muted-foreground">
        {zh ? `已更新 · ${unread} 份待查看` : `${unread} unread`}
      </p>
      <ul className="divide-y divide-border/60">
        {reports.map(({ title, report, status }) => (
          <li key={report.diagnosticReportId} className="flex items-start gap-2 py-1.5">
            <div className="min-w-0 flex-1">
              <p role="status" className={cn('text-sm font-medium', status === '待查看' ? 'text-warning' : status === '已复核' ? 'text-success' : 'text-info')}>
                {title} · {zh ? `第 ${report.revisionNumber} 版` : `v${report.revisionNumber} · `}{reportStatusLabel(status, locale)}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {zh ? '签发' : 'Issued'} {formatClinicalDateTime(report.issuedAt, locale)}
              </p>
              <p className="line-clamp-2 text-xs text-foreground/85">
                {conclusion(report)}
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
    </AdviceReportCard>
  )
}
