import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { reportRecords, type ReportRecord } from '../diagnostics/index.ts'

export function VisitReportSummary({ detail, locale, onOpen }: {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onOpen: (kind: ReportRecord['kind'], requestId: string, reportId: string) => void
}) {
  const zh = locale === 'zh-CN'
  const reports = reportRecords(detail, locale).flatMap(({ kind, request, title }) =>
    request.report ? [{ kind, id: request.id, title, report: request.report }] : [])
  if (!reports.length) return null
  const heading = zh ? '复诊摘要' : 'Results this visit'
  return <section className="space-y-1 rounded-lg border border-info/25 bg-info/5 px-3 py-2 text-sm" aria-label={heading}>
    <h3 className="font-semibold text-info">{heading}</h3>
    {reports.map(({ kind, id, title, report }) => (
      <div key={id}>
        <Button variant="link" className="h-auto max-w-full justify-start p-0 text-left whitespace-normal" onClick={() => onOpen(kind, id, report.diagnosticReportId)}>
          {title} · {zh ? '本院' : 'Local'} · {formatClinicalDateTime(report.issuedAt, locale)} · v{report.revisionNumber} · {report.acknowledgement
            ? (zh ? '已阅' : 'Reviewed') : (zh ? '待复核' : 'Review required')}
        </Button>
        <p className="line-clamp-2">{'conclusion' in report ? report.conclusion : 'diagnosis' in report ? report.diagnosis : null}</p>
      </div>
    ))}
  </section>
}
