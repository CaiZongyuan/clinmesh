import type { ClinicalNoteReportSummary } from '@clinmesh/contracts/clinical-proposal'
import { XIcon } from 'lucide-react'
import { useReportViewerDisplay } from './use-report-viewer-display.ts'
import { ExaminationReportText } from '../diagnostics/index.ts'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getImagingStudy, getImagingStudyBlock, sessionQueryKey } from '../../shell/api-client.ts'
import { buildClinicalImagingScopeKey } from '../../shell/plugin-contracts.ts'
import {
  ImagingViewerSlot,
  useIsPluginEnabled,
  type ImagingViewerSource,
} from '../../shell/plugin-registry.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { reportRecordId, reportRecords, reportStatus, reportStatusLabel, type ReportRecord } from '../../shell/outpatient-report-records.ts'
import { ReportText as ImagingReportText } from '../diagnostics/index.ts'
import { LaboratoryReportVersion } from './laboratory-page.tsx'
import type { OutpatientInvestigationActionContext } from '../diagnostics/index.ts'
import { ReportText as PathologyReportText } from './pathology-page.tsx'
import {
  readSameVisitViewIntent,
  reportViewIdentity,
  sameVisitReportViewStorageKey,
  useSameVisitReportView,
} from './use-same-visit-report-view.ts'

interface ReaderProps {
  summary?: ClinicalNoteReportSummary | undefined
  onReview?: (() => void) | undefined
  context: OutpatientInvestigationActionContext; detail: DoctorCaseDetail; locale: WorkspaceLocale; readOnly: boolean
  initialId: string
  onClose(): void
}

export function OutpatientReportReader({ initialId, onClose: close, context, detail, locale, readOnly, summary, onReview }: ReaderProps) {
  const zh = locale === 'zh-CN'
  const records = reportRecords(detail, locale).filter(record => record.request.report)
  const intentStorageKey = sameVisitReportViewStorageKey(context)
  const [selected, setSelected] = useState(() => {
    const target = records.find(record => record.request.report?.diagnosticReportId === initialId || reportRecordId(record) === initialId)
    return readSameVisitViewIntent(intentStorageKey)?.identity ?? (target && reportViewIdentity(target))
  })
  const {
    failedIdentities,
    pendingIntent,
    recordReady,
    recoverOriginalView,
    recovering,
    recoveryNotice,
    resetAttempt,
  } = useSameVisitReportView({ context, detail, locale, readOnly })
  const current = records.find(record => reportViewIdentity(record) === selected)
  const status = (record: ReportRecord) => reportStatusLabel(reportStatus(record, detail)!, locale)

  const onReady = useCallback((ready: boolean) => {
    if (!current || !selected) return
    recordReady(current, ready)
  }, [current, recordReady, selected])
  return (
    <Dialog open onOpenChange={value => { if (!value) close() }}>
      <DialogContent showCloseButton={false} className="max-h-[88svh] overflow-hidden sm:h-[min(66svh,38rem)] sm:max-w-3xl sm:flex sm:flex-col">
        <DialogHeader className="flex-row items-center gap-2">
          <DialogTitle>{zh ? '本次报告' : 'Current visit reports'}</DialogTitle>
          <span className="text-xs text-muted-foreground tabular-nums">{records.length}{zh ? ' 份' : ' reports'}</span>
          {summary && summary.status !== 'stale' && onReview && !readOnly ? (
            <Button
              className="ml-auto"
              size="sm"
              type="button"
              variant="outline"
              onClick={() => { close(); onReview() }}
            >
              {zh ? '核对病历' : 'Review record'}
            </Button>
          ) : null}
        </DialogHeader>
        <DialogClose
          render={
            <Button
              aria-label={zh ? '关闭阅读窗口' : 'Close reading window'}
              className="absolute top-3 right-3"
              size="icon-sm"
              title={zh ? '关闭阅读窗口' : 'Close reading window'}
              type="button"
              variant="ghost"
            />
          }
        >
          <XIcon />
        </DialogClose>
        {pendingIntent !== null ? (
          <div className="px-4 pt-2">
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
          </div>
        ) : null}
        <div className="grid min-h-0 flex-1 gap-3 overflow-y-auto p-4 lg:grid-cols-[12rem_minmax(0,1fr)]">
          <section className="space-y-2 border-r pr-3">{records.map(record => {
            const recordIdentity = reportViewIdentity(record)
            return (
              <Button key={recordIdentity} variant={selected === recordIdentity ? 'secondary' : 'ghost'}
                className="h-auto w-full flex-wrap justify-start whitespace-normal"
                aria-label={(zh ? '打开报告：' : 'Open report: ') + record.title}
                onClick={() => { resetAttempt(recordIdentity); setSelected(recordIdentity) }}>
                <span className="w-full text-left">{record.title}</span>
                <span className="text-xs text-muted-foreground">{zh ? `第 ${record.request.report!.revisionNumber} 版` : `v${record.request.report!.revisionNumber}`}</span>
                <Badge variant={reportStatus(record, detail) === '待查看' ? 'warning' : record.request.report?.acknowledgement ? 'success' : 'info'}>{status(record)}</Badge>
              </Button>
            )
          })}</section>
          <div className="min-w-0">
            {selected && failedIdentities.has(selected) && <p role="alert">{zh ? '查看记录未保存，请重新打开最新报告。' : 'View not saved. Reopen the current report.'}</p>}
            {current ? <ReportPreview key={`${context.caseId}:${selected}`} record={current} locale={locale} onReady={onReady} scopePrefix={`outpatient:${context.caseId}`} status={status(current)} />
              : <p>{zh ? '请打开最新报告全文。' : 'Open a current report.'}</p>}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function ReportPreview({ record, locale, onReady, scopePrefix, status }: {
  scopePrefix?: string
  status?: string
  record: ReportRecord | { kind?: undefined; title: string; request: Pick<ReportRecord['request'], 'report'> }; locale: WorkspaceLocale; onReady: (ready: boolean) => void }) {
  const imagingViewerEnabled = useIsPluginEnabled('imaging-viewer')
  // Reactive read-only cache subscription so Epoch / role changes immediately update scopeKey and tear down 3D iframes.
  const sessionQuery = useQuery<SessionContext | undefined>({
    queryKey: sessionQueryKey,
    queryFn: () => Promise.resolve(undefined),
    enabled: false,
  })
  const report = record.request.report
  const studyId = imagingViewerEnabled && report && 'studyId' in report ? report.studyId : undefined
  const scopeKey = buildClinicalImagingScopeKey(
    sessionQuery.data?.actor,
    scopePrefix ?? 'outpatient-report',
    report?.diagnosticReportId,
    studyId,
  )
  const study = useQuery({ enabled: studyId !== undefined, gcTime: 0, queryKey: ['outpatient-reader-study', studyId, scopeKey], queryFn: ({ signal }) => getImagingStudy(studyId!, signal) })
  const source = useMemo<ImagingViewerSource | undefined>(() => study.data === undefined || studyId === undefined ? undefined
    : { study: study.data, loadBlock: (path, signal) => getImagingStudyBlock(studyId, path, signal) }, [study.data, studyId])
  const display = useReportViewerDisplay(JSON.stringify([scopeKey, report?.diagnosticReportId, report?.diagnosticReportVersion]),
    study.isError ? undefined : source)
  useEffect(() => {
    onReady(!!report && (studyId === undefined || display.shown))
  }, [report, studyId, display.shown, onReady])
  if (!report) return null
  return <article aria-label={locale === 'zh-CN' ? '当前报告全文' : 'Current full report'} className="min-w-0 space-y-3">
    <h3 className="font-semibold">{record.title}</h3>
    <p className="text-xs text-muted-foreground">{locale === 'zh-CN' ? '签发 ' : 'Issued '}{formatClinicalDateTime(report.issuedAt, locale)} · {locale === 'zh-CN' ? `第 ${report.revisionNumber} 版` : `v${report.revisionNumber}`}{status && ` · ${status}`}</p>
    {'technique' in report && 'results' in report ? <ExaminationReportText outpatient report={report} locale={locale} /> : 'results' in report ? <LaboratoryReportVersion current showHeader={false} locale={locale} messages={getWorkspaceMessages(locale)} report={report} />
      : 'microscopy' in report ? <PathologyReportText locale={locale} report={report} /> : <ImagingReportText locale={locale} report={report} />}
    {studyId === undefined ? null : study.isPending ? <p role="status">{locale === 'zh-CN' ? '正在读取影像或切片' : 'Loading images or slides'}</p>
      : study.isError || !source || !source.study.available ? <Alert variant="destructive">
        <AlertTitle>{locale === 'zh-CN' ? '影像或切片暂不可读' : 'Images or slides unavailable'}</AlertTitle>
        <AlertDescription>
          <Button variant="outline" size="sm" disabled={study.isFetching} onClick={() => { void study.refetch() }}>
            {locale === 'zh-CN' ? '重新读取影像或切片' : 'Reload images or slides'}
          </Button>
        </AlertDescription>
      </Alert>
        : <ImagingViewerSlot clinicalContext={{ scopeKey }} key={`${scopeKey}:${display.generation}`} locale={locale} source={source} onFrameShown={display.markShown} />}
  </article>
}
