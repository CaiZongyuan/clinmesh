import type { ClinicalNoteReportSummary } from '@clinmesh/contracts/clinical-proposal'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon } from 'lucide-react'
import { useCallback, useId, useState } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { reportRecordId, reportRecords, reportStatus, reportStatusLabel, type ReportRecord } from '../../shell/outpatient-report-records.ts'
export { investigationStage } from '../../shell/outpatient-report-records.ts'
import { OutpatientInvestigationActions, type OutpatientInvestigationActionContext } from '../diagnostics/index.ts'
import {
  INVESTIGATION_CATEGORIES,
  InvestigationCategoryFilterBar,
  investigationCategoryLabel,
  type InvestigationCategoryFilterValue,
} from './investigation-category-filter.tsx'
import { ReportPreview } from './outpatient-report-reader.tsx'
import { reportViewIdentity, useSameVisitReportView } from './use-same-visit-report-view.ts'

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

function InlineReportPreviewItem({
  failed,
  locale,
  onReady,
  record,
  statusLabel,
}: {
  readonly failed: boolean
  readonly locale: WorkspaceLocale
  readonly onReady: (record: ReportRecord, ready: boolean) => void
  readonly record: ReportRecord
  readonly statusLabel: string
}) {
  const zh = locale === 'zh-CN'
  const handleReady = useCallback((ready: boolean) => {
    onReady(record, ready)
  }, [onReady, record])

  return (
    <div className="min-w-0 space-y-2 border-t bg-muted/15 px-4 py-3" data-inline-report-panel={reportRecordId(record)}>
      {failed ? (
        <p className="text-xs text-destructive" role="alert">
          {zh ? '查看记录未保存，请重新展开最新报告。' : 'View not saved. Reopen the current report.'}
        </p>
      ) : null}
      <ReportPreview
        key={reportViewIdentity(record)}
        locale={locale}
        onReady={handleReady}
        record={record}
        status={statusLabel}
      />
    </div>
  )
}

export function InvestigationOverview({
  context,
  detail,
  locale,
  onRead: _onRead,
  onReview,
  readOnly,
  summary,
}: {
  context: OutpatientInvestigationActionContext
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onRead?: ((recordId: string) => void) | undefined
  onReview?: (() => void) | undefined
  readOnly: boolean
  summary?: ClinicalNoteReportSummary | undefined
}) {
  const zh = locale === 'zh-CN'
  const text = (value: readonly [string, string]) => value[zh ? 0 : 1]
  const reportsHeading = useId(), pendingHeading = useId()
  const [categoryState, setCategoryState] = useState<{ caseId: string; category: InvestigationCategoryFilterValue }>({
    caseId: detail.caseId,
    category: 'all',
  })
  // 按 recordId -> 当前签发版本 identity 记录展开项；报告修订出新版后自动收起，等待医生主动再展开。
  const [expandedState, setExpandedState] = useState<{ caseId: string; byRecordId: Record<string, string> }>({
    caseId: detail.caseId,
    byRecordId: {},
  })
  const expandedByRecordId = expandedState.caseId === detail.caseId ? expandedState.byRecordId : {}

  const {
    failedIdentities,
    pendingIntent,
    recordReady,
    recoverOriginalView,
    recovering,
    recoveryNotice,
    resetAttempt,
  } = useSameVisitReportView({ context, detail, locale, readOnly })

  const records = reportRecords(detail, locale)
  const unread = records.filter(record => reportStatus(record, detail) === '待查看').sort(byPriority)
  const reports = [...unread, ...records.filter(record => reportStatus(record, detail) === '已查看待复核').sort(byPriority),
    ...records.filter(record => reportStatus(record, detail) === '已复核').sort(byPriority)]
  const pending = records.filter(record => inFlightStatuses.has(record.request.status))

  const presentKinds = INVESTIGATION_CATEGORIES.filter(kind => reports.some(record => record.kind === kind) || pending.some(record => record.kind === kind))
  const effectiveCategory: InvestigationCategoryFilterValue = categoryState.caseId === detail.caseId
    && categoryState.category !== 'all'
    && presentKinds.includes(categoryState.category)
    ? categoryState.category
    : 'all'

  const visibleReports = effectiveCategory === 'all' ? reports : reports.filter(record => record.kind === effectiveCategory)
  const visibleUnread = effectiveCategory === 'all' ? unread : unread.filter(record => record.kind === effectiveCategory)
  const visiblePending = effectiveCategory === 'all' ? pending : pending.filter(record => record.kind === effectiveCategory)
  const unreadCount = (rank: number) => visibleUnread.filter(record => labSeverity(record)?.rank === rank).length
  const critical = unreadCount(0), abnormal = unreadCount(1)
  const counts = Object.fromEntries(
    presentKinds.map(kind => [
      kind,
      reports.filter(record => record.kind === kind).length + pending.filter(record => record.kind === kind).length,
    ]),
  )

  const toggleReport = (record: ReportRecord) => {
    const recId = reportRecordId(record)
    const id = reportViewIdentity(record)
    const currentlyExpanded = expandedByRecordId[recId] === id
    if (!currentlyExpanded) {
      resetAttempt(id)
    }
    setExpandedState((current) => {
      const base = current.caseId === detail.caseId ? current.byRecordId : {}
      const next = { ...base }
      if (currentlyExpanded) {
        delete next[recId]
      } else {
        next[recId] = id
      }
      return { caseId: detail.caseId, byRecordId: next }
    })
  }

  return <div className="flex min-w-0 flex-col gap-4">
    {presentKinds.length < 2 ? null : (
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <InvestigationCategoryFilterBar
          ariaLabel={text(['按类别筛选报告', 'Filter reports by category'])}
          counts={counts}
          dataAttribute="report"
          locale={locale}
          onChange={category => setCategoryState({ caseId: detail.caseId, category })}
          presentCategories={presentKinds}
          totalCount={reports.length + pending.length}
          value={effectiveCategory}
        />
      </div>
    )}
    {visibleReports[0] === undefined ? null : <section aria-labelledby={reportsHeading} className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold" id={reportsHeading}>{text([`报告 ${visibleReports.length} 份 · 待查看 ${visibleUnread.length}`, `Reports ${visibleReports.length} · Unread ${visibleUnread.length}`])}</h3>
        {critical > 0 ? <Badge variant="destructive">{text([`危急值 ${critical} 份`, `Critical: ${critical}`])}</Badge> : null}
        {abnormal > 0 ? <Badge variant="warning">{text([`异常 ${abnormal} 份`, `Abnormal: ${abnormal}`])}</Badge> : null}
        {summary && summary.status !== 'stale' && onReview && !readOnly ? (
          <Button
            className="ml-auto"
            onClick={onReview}
            size="sm"
            type="button"
            variant="outline"
          >
            {zh ? '核对病历' : 'Review record'}
          </Button>
        ) : null}
      </div>
      {pendingIntent !== null ? (
        <Alert>
          <AlertTitle>{zh ? '原查看记录结果待查明' : 'Original view result unknown'}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{recoveryNotice ?? (zh ? '已暂停新的查看写入，请先查询原回执恢复。' : 'New view writes are paused. Look up the original receipt to recover.')}</span>
            <Button
              data-agent-confirm={zh ? '恢复原查看记录' : 'Recover original view'}
              disabled={recovering}
              onClick={() => { void recoverOriginalView() }}
              size="sm"
              type="button"
              variant="outline"
            >
              {zh ? '恢复原查看记录' : 'Recover original view'}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <ul className="flex flex-col gap-2">{visibleReports.map(record => {
        const recId = reportRecordId(record)
        const id = reportViewIdentity(record)
        const isExpanded = expandedByRecordId[recId] === id
        const severity = labSeverity(record)
        const status = reportStatus(record, detail)!
        const statusLabel = reportStatusLabel(status, locale)
        const isUnread = status === '待查看'
        const toggleLabel = isExpanded ? text(['收起', 'Collapse']) : text(['阅读', 'Read'])
        return <li className="min-w-0 overflow-hidden rounded-lg border bg-card" key={recId}>
          <Button
            aria-expanded={isExpanded}
            aria-label={`${toggleLabel}${text(['：', ': '])}${record.title}`}
            className="h-auto min-h-11 w-full justify-between gap-3 rounded-none px-3 py-2.5 text-left font-normal whitespace-normal hover:bg-muted/40"
            onClick={() => toggleReport(record)}
            type="button"
            variant="ghost"
          >
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="min-w-0 font-medium break-words text-foreground">{record.title}</span>
              {severity && <span className={severity.rank === 0 ? 'text-xs font-medium text-destructive' : severity.rank === 1 ? 'text-xs font-medium text-warning' : 'text-xs text-muted-foreground'}>{text(severity.label)}</span>}
              <span className="text-xs text-muted-foreground">{investigationCategoryLabel(record.kind, locale)} · {zh ? '签发' : 'Issued'} {formatClinicalDateTime(record.request.report!.issuedAt, locale)}</span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <Badge variant={isUnread ? 'warning' : record.request.report?.acknowledgement ? 'success' : 'info'}>
                {statusLabel}
              </Badge>
              <span className="text-xs font-medium text-muted-foreground">{toggleLabel}</span>
              <ChevronDownIcon aria-hidden="true" className={cn('size-4 shrink-0 text-muted-foreground transition-transform', isExpanded && 'rotate-180')} />
            </span>
          </Button>
          {isExpanded ? (
            <InlineReportPreviewItem
              failed={failedIdentities.has(id)}
              locale={locale}
              onReady={recordReady}
              record={record}
              statusLabel={statusLabel}
            />
          ) : null}
        </li>
      })}</ul>
    </section>}
    {/* 未完成行为空时仍挂载，取消或重试结果待查明时可在此恢复。 */}
    <section aria-labelledby={visiblePending.length > 0 ? pendingHeading : undefined} className="flex min-w-0 flex-col gap-1 empty:hidden">
      {visiblePending.length === 0 ? null : <h3 className="text-sm font-semibold" id={pendingHeading}>{text([`未完成 ${visiblePending.length} 项`, `Not completed: ${visiblePending.length}`])}</h3>}
      {INVESTIGATION_CATEGORIES.map(kind => <OutpatientInvestigationActions category={investigationCategoryLabel(kind, locale)} context={context} key={kind} kind={kind} locale={locale} readOnly={readOnly}
        records={visiblePending.filter(record => record.kind === kind).map(({ request, title }) => ({ request, title }))} />)}
    </section>
  </div>
}
