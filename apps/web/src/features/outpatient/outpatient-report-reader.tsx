import type { ClinicalNoteReportSummary } from '@clinmesh/contracts/clinical-proposal'
import { XIcon } from 'lucide-react'
import { useReportViewerDisplay } from './use-report-viewer-display.ts'
import { ExaminationReportText } from '../diagnostics/index.ts'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { sameVisitReportViewResponseSchema, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError, apiGet, apiMutation, getImagingStudy, getImagingStudyBlock, newIdempotencyKey } from '../../shell/api-client.ts'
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

interface ReaderProps {
  summary?: ClinicalNoteReportSummary | undefined
  onReview?: (() => void) | undefined
  context: OutpatientInvestigationActionContext; detail: DoctorCaseDetail; locale: WorkspaceLocale; readOnly: boolean
  initialId: string
  onClose(): void
}

function identity(record: ReportRecord) {
  const report = record.request.report!
  return JSON.stringify([reportRecordId(record), report.diagnosticReportId, report.diagnosticReportVersion])
}

const SAME_VISIT_VIEW_OPERATION_ID = 'same-visit-report.view'
const sameVisitViewIntentSchema = z.object({
  identity: z.string().min(1),
  reportId: z.string().min(1),
  version: z.string().min(1),
  key: z.string().min(8),
}).strict()
type SameVisitViewIntent = z.infer<typeof sameVisitViewIntentSchema>

function readSameVisitViewIntent(storageKey: string): SameVisitViewIntent | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = sameVisitViewIntentSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function writeSameVisitViewIntent(storageKey: string, intent: SameVisitViewIntent | null): void {
  try {
    if (intent === null) window.sessionStorage.removeItem(storageKey)
    else window.sessionStorage.setItem(storageKey, JSON.stringify(intent))
  } catch {
    // 遵循私稿存储异常不阻断主流程原则
  }
}

function isDefiniteViewRejection(error: unknown): boolean {
  return error instanceof ApiClientError
    && error.status >= 400
    && error.status < 500
    && !['UNEXPECTED_RESPONSE', 'IDEMPOTENCY_KEY_REUSED'].includes(error.code)
}

export function OutpatientReportReader({ initialId, onClose: close, context, detail, locale, readOnly, summary, onReview }: ReaderProps) {
  const zh = locale === 'zh-CN'
  const records = reportRecords(detail, locale).filter(record => record.request.report)
  const { session, caseId, patientId, encounterId } = context
  const scope = { accountId: session.user.id, actor: session.actor, caseId, patientId, encounterId }
  const intentStorageKey = `same-visit-view-intent:clinmesh.outpatient-report-reader:v1:${encodeURIComponent(JSON.stringify(scope))}`
  const [selected, setSelected] = useState(() => {
    const target = records.find(record => record.request.report?.diagnosticReportId === initialId || reportRecordId(record) === initialId)
    return readSameVisitViewIntent(intentStorageKey)?.identity ?? (target && identity(target))
  })
  const [failed, setFailed] = useState<string>()
  const [pendingIntent, setPendingIntent] = useState<SameVisitViewIntent | null>(() => readSameVisitViewIntent(intentStorageKey))
  const [recovering, setRecovering] = useState(false)
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null)
  const attempted = useRef<string | undefined>(undefined)
  const current = records.find(record => identity(record) === selected)
  const status = (record: ReportRecord) => reportStatusLabel(reportStatus(record, detail)!, locale)

  const clearPendingIntent = useCallback(() => {
    writeSameVisitViewIntent(intentStorageKey, null)
    setPendingIntent(null)
  }, [intentStorageKey])

  const sendView = useCallback((intent: SameVisitViewIntent) => (
    apiMutation(
      `/api/his/v1/encounters/${encodeURIComponent(context.encounterId)}/reports/actions/view`,
      sameVisitReportViewResponseSchema,
      { input: { reportId: intent.reportId, version: intent.version } },
      { idempotencyKey: intent.key },
    )
  ), [context.encounterId])

  const recoverOriginalView = useCallback(async () => {
    const intent = pendingIntent ?? readSameVisitViewIntent(intentStorageKey)
    if (!intent || recovering) return
    setRecovering(true)
    setRecoveryNotice(null)
    try {
      let receipt
      try {
        receipt = await apiGet(
          `/api/his/v1/command-receipts?${new URLSearchParams({ operationId: SAME_VISIT_VIEW_OPERATION_ID, idempotencyKey: intent.key })}`,
          commandReceiptLookupSchema,
        )
      } catch (error) {
        if (!(error instanceof ApiClientError && error.status === 404 && error.code === 'COMMAND_RECEIPT_NOT_FOUND')) {
          setRecoveryNotice(zh ? '原查看回执查询失败，请稍后重试恢复。' : 'Failed to look up the original view receipt. Try again.')
          return
        }
      }
      if (receipt) {
        if (receipt.operationId !== SAME_VISIT_VIEW_OPERATION_ID || receipt.idempotencyKey !== intent.key || receipt.status !== 'completed') {
          setRecoveryNotice(zh ? '原查看记录仍在处理中，请稍后重试恢复。' : 'Original view record is still pending. Try again shortly.')
          return
        }
        const proof = sameVisitReportViewResponseSchema.parse(receipt.response)
        if (proof.data.reportId !== intent.reportId || proof.data.version !== intent.version) {
          setRecoveryNotice(zh ? '原查看回执与目标报告不一致，已停止写入。' : 'Original view receipt mismatch; write stopped.')
          return
        }
      } else {
        if (readOnly) {
          setRecoveryNotice(zh ? '当前就诊只读，未查到原回执。' : 'Encounter is read-only and original receipt was not found.')
          return
        }
        try {
          await sendView(intent)
        } catch (error) {
          if (isDefiniteViewRejection(error)) {
            clearPendingIntent()
            setFailed(intent.identity)
            await context.onChanged()
            return
          }
          setRecoveryNotice(zh ? '原查看记录结果仍待查明，请重新恢复。' : 'Original view result is still unknown. Please recover again.')
          return
        }
      }
      clearPendingIntent()
      attempted.current = undefined
      setFailed(undefined)
      await context.onChanged()
    } catch {
      setRecoveryNotice(zh ? '原查看回执校验失败，请重试恢复。' : 'Original view receipt verification failed. Try again.')
    } finally {
      setRecovering(false)
    }
  }, [clearPendingIntent, context, intentStorageKey, pendingIntent, readOnly, recovering, sendView, zh])

  const onReady = useCallback((ready: boolean) => {
    if (!ready || readOnly || !selected || !current || current.request.status !== 'reported'
      || attempted.current === selected || reportStatus(current, detail) !== '待查看' || pendingIntent !== null || recovering) return
    const existing = readSameVisitViewIntent(intentStorageKey)
    if (existing !== null) {
      setPendingIntent(existing)
      return
    }
    attempted.current = selected
    const report = current.request.report!
    const intent: SameVisitViewIntent = {
      identity: selected,
      reportId: report.diagnosticReportId,
      version: report.diagnosticReportVersion,
      key: newIdempotencyKey(),
    }
    writeSameVisitViewIntent(intentStorageKey, intent)
    void sendView(intent)
      .then(() => {
        clearPendingIntent()
        void context.onChanged()
      })
      .catch((error: unknown) => {
        if (isDefiniteViewRejection(error)) {
          clearPendingIntent()
          setFailed(selected)
          return
        }
        setPendingIntent(intent)
        setRecoveryNotice(zh ? '查看记录响应丢失，已停止后续写入，请凭原回执恢复。' : 'View response was lost. Subsequent writes are paused; recover using the original receipt.')
      })
  }, [clearPendingIntent, context, current, intentStorageKey, detail, pendingIntent, readOnly, recovering, selected, sendView, zh])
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
          <section className="space-y-2 border-r pr-3">{records.map(record =>
            <Button key={identity(record)} variant={selected === identity(record) ? 'secondary' : 'ghost'}
              className="h-auto w-full flex-wrap justify-start whitespace-normal"
              aria-label={(zh ? '打开报告：' : 'Open report: ') + record.title}
              onClick={() => { attempted.current = undefined; setFailed(undefined); setSelected(identity(record)) }}>
              <span className="w-full text-left">{record.title}</span>
              <span className="text-xs text-muted-foreground">{zh ? `第 ${record.request.report!.revisionNumber} 版` : `v${record.request.report!.revisionNumber}`}</span>
              <Badge variant={reportStatus(record, detail) === '待查看' ? 'warning' : record.request.report?.acknowledgement ? 'success' : 'info'}>{status(record)}</Badge>
            </Button>)}</section>
          <div className="min-w-0">
            {selected && failed === selected && <p role="alert">{zh ? '查看记录未保存，请重新打开最新报告。' : 'View not saved. Reopen the current report.'}</p>}
            {current ? <ReportPreview key={selected} record={current} locale={locale} onReady={onReady} status={status(current)} />
              : <p>{zh ? '请打开最新报告全文。' : 'Open a current report.'}</p>}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function ReportPreview({ record, locale, onReady, status }: {
  status?: string
  record: ReportRecord | { kind?: undefined; title: string; request: Pick<ReportRecord['request'], 'report'> }; locale: WorkspaceLocale; onReady: (ready: boolean) => void }) {
  const imagingViewerEnabled = useIsPluginEnabled('imaging-viewer')
  const report = record.request.report
  const studyId = imagingViewerEnabled && report && 'studyId' in report ? report.studyId : undefined
  const study = useQuery({ enabled: studyId !== undefined, gcTime: 0, queryKey: ['outpatient-reader-study', studyId ?? 'none'], queryFn: ({ signal }) => getImagingStudy(studyId!, signal) })
  const source = useMemo<ImagingViewerSource | undefined>(() => study.data === undefined || studyId === undefined ? undefined
    : { study: study.data, loadBlock: (path, signal) => getImagingStudyBlock(studyId, path, signal) }, [study.data, studyId])
  const display = useReportViewerDisplay(JSON.stringify([report?.diagnosticReportId, report?.diagnosticReportVersion]),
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
        : <ImagingViewerSlot key={display.generation} locale={locale} source={source} onFrameShown={display.markShown} />}
  </article>
}
