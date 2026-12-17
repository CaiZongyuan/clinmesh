import type { ClinicalNoteReportSummary } from '@clinmesh/contracts/clinical-proposal'
import { ReportDraftFeedback } from './report-draft-feedback.tsx'
import { ExaminationReportText } from '../diagnostics/index.ts'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { sameVisitReportViewResponseSchema, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiClientError, apiGet, apiMutation, getImagingStudy, getImagingStudyBlock, newIdempotencyKey } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import {
  ImagingViewerSlot,
  useIsPluginEnabled,
  type ImagingViewerSource,
} from '../../shell/plugin-registry.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { reportRecordId } from '../../shell/outpatient-report-records.ts'
export { reportRecordId } from '../../shell/outpatient-report-records.ts'
import { ReportText as ImagingReportText } from '../diagnostics/index.ts'
import { LaboratoryReportVersion } from './laboratory-page.tsx'
import type { OutpatientInvestigationActionContext } from '../diagnostics/index.ts'
import { reportDraftKey, reportIdentity, reportRecords, reportScope, reportSnapshot, ReportSelectionLimit, sameReport,
  type ReportRecord, type ReportRow } from '../diagnostics/index.ts'
import { useOutpatientReportWriter } from '../diagnostics/index.ts'
import { ReportText as PathologyReportText } from './pathology-page.tsx'
import { InvestigationBilling } from '../billing-drg/index.ts'
import { indicationLabel } from '../diagnostics/index.ts'

interface ReaderProps {
  summary?: ClinicalNoteReportSummary | undefined
  onReview?: (() => void) | undefined
  context: OutpatientInvestigationActionContext; detail: DoctorCaseDetail; locale: WorkspaceLocale; readOnly: boolean
  /** 页面上的阅读入口；open 可指定先打开哪一份报告。 */
  children?: ((open: (recordId?: string) => void) => ReactNode) | undefined
}
export function OutpatientReportReader(props: ReaderProps) {
  if (props.detail.sameVisitReportViews) return <SameVisitReader key={reportDraftKey(reportScope(props.context))} {...props} />
  return <ReportReaderSession key={reportDraftKey(reportScope(props.context))} {...props} />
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

function SameVisitReader({ children, context, detail, locale, readOnly, summary, onReview }: ReaderProps) {
  const zh = locale === 'zh-CN'
  const records = reportRecords(detail, locale).filter(record => record.request.report)
  const intentStorageKey = `same-visit-view-intent:${reportDraftKey(reportScope(context))}`
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const [pendingIntent, setPendingIntent] = useState<SameVisitViewIntent | null>(() => readSameVisitViewIntent(intentStorageKey))
  const [recovering, setRecovering] = useState(false)
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null)
  const attempted = useRef<string | undefined>(undefined)
  const identity = (record: ReportRecord) => reportIdentity(reportSnapshot(record)!)
  const current = records.find(record => identity(record) === selected)
  const viewed = (record: ReportRecord) => detail.sameVisitReportViews?.some(view =>
    view.reportId === record.request.report?.diagnosticReportId && view.version === record.request.report.diagnosticReportVersion)
  const pending = records.filter(record => record.request.status === 'reported' && !viewed(record))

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
    if (!ready || readOnly || !open || !selected || !current || current.request.status !== 'reported'
      || attempted.current === selected || viewed(current) || pendingIntent !== null || recovering) return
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
  }, [clearPendingIntent, context, current, intentStorageKey, open, pendingIntent, readOnly, recovering, selected, sendView, viewed, zh])
  if (records.length === 0 && !children) return null
  const label = records.length > 1 ? zh ? '连续阅读报告' : 'Read reports continuously' : zh ? '查看报告' : 'View reports'
  const close = () => { setOpen(false); setSelected(undefined) }
  const openReader = (id?: string) => {
    attempted.current = undefined
    setFailed(undefined)
    setRecoveryNotice(null)
    const savedIntent = readSameVisitViewIntent(intentStorageKey)
    setPendingIntent(savedIntent)
    const target = id ? records.find(record => reportRecordId(record) === id) : undefined
    setSelected(savedIntent ? savedIntent.identity : (target ? identity(target) : undefined))
    setOpen(true)
    void context.onChanged()
  }
  return <>
    {children ? children(openReader) : (
      <Button aria-label={label} variant="outline" onClick={() => openReader()}>{label}
        {pending.length > 0 && <Badge variant="secondary">{pending.length}{zh ? ' 份未查看' : ' unread'}</Badge>}
      </Button>
    )}
    <Dialog open={open} onOpenChange={value => { if (!value) close() }}>
      <DialogContent showCloseButton={false} className="max-w-[min(94vw,72rem)]">
        <DialogHeader>
          <div className="flex items-center justify-between">
            <DialogTitle>{zh ? '本次报告全文' : 'Current visit reports'}</DialogTitle>
            <DialogClose render={<Button size="sm" variant="ghost" />}>{zh ? '关闭阅读窗口' : 'Close reading window'}</DialogClose>
          </div>
          <DialogDescription>{context.patientName} · {zh ? '打开全文记录查看，签署时复核。' : 'Open each report to record a view. Review when signing.'}</DialogDescription>
        </DialogHeader>
        {summary && onReview && !readOnly && <ReportDraftFeedback summary={summary} zh={zh} onReview={() => { close(); onReview() }} />}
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
        <div className="grid min-h-0 gap-3 overflow-y-auto p-4 lg:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)]">
          <section className="space-y-2">{records.map(record =>
            <Button key={identity(record)} variant={selected === identity(record) ? 'secondary' : 'outline'}
              className="h-auto w-full flex-wrap justify-start whitespace-normal"
              aria-label={(zh ? '打开报告：' : 'Open report: ') + record.title}
              onClick={() => { attempted.current = undefined; setFailed(undefined); setSelected(identity(record)) }}>
              {record.title} · v{record.request.report!.revisionNumber}
              <Badge variant="secondary">{record.request.status === 'acknowledged' ? zh ? '已复核' : 'Reviewed'
                : viewed(record) ? zh ? '已查看 · 未复核' : 'Viewed · pending review' : zh ? '未查看' : 'Unread'}</Badge>
            </Button>)}</section>
          <div className="min-w-0">
            {selected && failed === selected && <p role="alert">{zh ? '查看记录未保存，请重新打开最新报告。' : 'View not saved. Reopen the current report.'}</p>}
            {current ? <ReportPreview key={selected} record={current} locale={locale} onReady={onReady} />
              : <p>{zh ? '请打开最新报告全文。' : 'Open a current report.'}</p>}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </>
}

export function ReportPreview({ record, locale, onReady }: {
  record: ReportRecord | { kind?: undefined; title: string; request: Pick<ReportRecord['request'], 'report'> }; locale: WorkspaceLocale; onReady: (ready: boolean) => void }) {
  const imagingViewerEnabled = useIsPluginEnabled('imaging-viewer')
  const report = record.request.report
  const studyId = imagingViewerEnabled && report && 'studyId' in report ? report.studyId : undefined
  const study = useQuery({ enabled: studyId !== undefined, gcTime: 0, queryKey: ['outpatient-reader-study', studyId ?? 'none'], queryFn: ({ signal }) => getImagingStudy(studyId!, signal) })
  const source = useMemo<ImagingViewerSource | undefined>(() => study.data === undefined || studyId === undefined ? undefined
    : { study: study.data, loadBlock: (path, signal) => getImagingStudyBlock(studyId, path, signal) }, [study.data, studyId])
  const generation = useRef(0)
  const shown = useRef(false)
  const frameGeneration = generation.current
  useEffect(() => {
    if (report && ('results' in report || studyId === undefined)) onReady(true)
    else if (study.isError || study.data?.available !== true) { generation.current++; shown.current = false; onReady(false) }
    else if (shown.current) onReady(true)
  }, [report, studyId, study.isError, study.data?.available, onReady])
  const frameShown = useCallback(() => { if (frameGeneration !== generation.current) return; shown.current = true; onReady(study.data?.available === true && !study.isError) }, [frameGeneration, onReady, study.data?.available, study.isError])
  if (!report) return null
  const indicationText = 'indicationCode' in record.request
    ? indicationLabel(record.request.indicationCode, getWorkspaceMessages(locale))
    : 'purpose' in record.request ? record.request.purpose
    : 'indication' in record.request ? record.request.indication : undefined
  return <article aria-label={locale === 'zh-CN' ? '当前报告全文' : 'Current full report'} className="min-w-0 space-y-3">
    <h3 className="font-semibold">{record.title}</h3>
    {indicationText === undefined ? null : <p className="text-xs text-muted-foreground">{record.kind === 'pathology' ? locale === 'zh-CN' ? '会诊目的：' : 'Purpose: ' : locale === 'zh-CN' ? '适应证：' : 'Indication: '}{indicationText}</p>}
    {'billing' in record.request ? <InvestigationBilling billing={record.request.billing} locale={locale} /> : null}
    {'technique' in report && 'results' in report ? <ExaminationReportText report={report} locale={locale} /> : 'results' in report ? <LaboratoryReportVersion current locale={locale} messages={getWorkspaceMessages(locale)} report={report} />
      : 'microscopy' in report ? <PathologyReportText locale={locale} report={report} /> : <ImagingReportText locale={locale} report={report} />}
    {studyId === undefined ? null : study.isPending ? <p role="status">{locale === 'zh-CN' ? '正在读取影像或切片' : 'Loading images or slides'}</p>
      : study.isError || !source || !source.study.available ? <Alert variant="destructive">
        <AlertTitle>{locale === 'zh-CN' ? '影像或切片暂不可读' : 'Images or slides unavailable'}</AlertTitle>
        <AlertDescription>
          <p>{locale === 'zh-CN' ? '成功显示影像或切片后才能选择已阅。' : 'Images or slides must display successfully before you can select acknowledgement.'}</p>
          <Button variant="outline" size="sm" disabled={study.isFetching} onClick={() => { void study.refetch() }}>
            {locale === 'zh-CN' ? '重新读取影像或切片' : 'Reload images or slides'}
          </Button>
        </AlertDescription>
      </Alert>
        : <ImagingViewerSlot key={`${studyId}:${source.study.available}`} locale={locale} source={source} onFrameShown={frameShown} />}
  </article>
}
const messageCopy = {
  limit: ['最多保留20项，请先移除不需要的报告', 'Keep at most 20 items. Remove unwanted reports first.'],
  storage: ['无法读取或保存待确认清单，已停止写入。请恢复存储后重新读取。', 'The pending list could not be read or saved. Writes have stopped. Restore storage and reload.'],
  unknown: ['原结果仍待查明，后续项目已停止。请恢复原已阅。', 'The original result is unknown. Subsequent items have stopped. Recover the original acknowledgement.'],
  resolved: ['原已阅已查明，余项请重新打开报告并核对确认。', 'The original acknowledgement is resolved. Reopen and review the remaining reports before confirming.'],
  changed: ['阅读窗口、报告或患者状态已变化，请重新打开并核对。', 'The reading window, report or patient state changed. Reopen and review.'],
  stopped: ['本次办理已停止；原结果待查明时请先恢复，余项需重新阅读核对。', 'This attempt stopped. Recover any unknown original result, then reopen and review remaining reports.'],
  readonly: ['当前就诊只读，未查到原回执；请保留原已阅。', 'This encounter is read-only and the original receipt was not found. Keep the original acknowledgement.'],
  unsent: ['当前就诊只读，本项尚未发送；输入已保留。', 'This encounter is read-only. This item was not sent and the input was kept.'],
} as const
const outcomeCopy = { success: ['已确认已阅', 'Acknowledged'], rejected: ['未完成，请重新核对', 'Not completed; review again'], unknown: ['结果待查明，后续项目已停止', 'Result unknown; subsequent items stopped'], waiting: ['尚未办理', 'Not yet processed'] } as const
function ReportReaderSession({ children, context, detail, locale, readOnly, summary, onReview }: ReaderProps) {
  const imagingViewerEnabled = useIsPluginEnabled('imaging-viewer')
  const text = (copy: readonly [string, string]) => copy[locale === 'zh-CN' ? 0 : 1]
  const writer = useOutpatientReportWriter(context, readOnly), records = reportRecords(detail, locale)
  const [open, setOpen] = useState(false), [selectedId, setSelectedId] = useState<string | null>(null), [ready, setReady] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState(''), [page, setPage] = useState(0), [filter, setFilter] = useState<'all' | 'unread' | 'progress'>('all')
  const [review, setReview] = useState<ReportRow[] | null>(null), [discard, setDiscard] = useState(false)
  // Keep only already displayed studies observed while switching reports. Metadata cannot grant reading eligibility.
  const displayedStudies = imagingViewerEnabled
    ? records.flatMap(record => {
        const current = reportSnapshot(record), report = record.request.report
        return open && current && ready.has(reportIdentity(current)) && report && 'studyId' in report ? [{ identity: reportIdentity(current), studyId: report.studyId }] : []
      })
    : []
  const studyStates = useQueries({ queries: displayedStudies.map(item => ({ queryKey: ['outpatient-reader-study', item.studyId],
    queryFn: ({ signal }: { signal: AbortSignal }) => getImagingStudy(item.studyId, signal), gcTime: 0 })) })
  const unavailable = displayedStudies.filter((_, index) => studyStates[index]?.isError || studyStates[index]?.data?.available !== true).map(item => item.identity)
  const unavailableKey = JSON.stringify(unavailable)
  useEffect(() => {
    if (unavailableKey === '[]') return
    const identities: string[] = JSON.parse(unavailableKey)
    setReady(previous => { const next = new Set(previous); for (const identity of identities) next.delete(identity); return next })
  }, [unavailableKey])
  const generation = useRef(0), live = useRef({ open, ready, records, unavailable })
  live.current = { open, ready, records, unavailable }
  const selectedRecord = records.find(item => reportRecordId(item) === selectedId), snapshot = selectedRecord && reportSnapshot(selectedRecord), shownIdentity = snapshot && reportIdentity(snapshot)
  const currentPreview = useRef(shownIdentity), readerGeneration = generation.current
  currentPreview.current = shownIdentity
  const onReady = useCallback((value: boolean) => {
    if (!shownIdentity || !open || generation.current !== readerGeneration || currentPreview.current !== shownIdentity) return
    setReady(previous => { if (previous.has(shownIdentity) === value) return previous; const next = new Set(previous); if (value) next.add(shownIdentity); else next.delete(shownIdentity); return next })
  }, [shownIdentity, open, readerGeneration])
  const close = () => { generation.current++; setOpen(false); setReady(new Set()); setSelectedId(null); setReview(null); setDiscard(false) }
  const blocked = readOnly || writer.error || writer.busy || writer.draft?.intent != null
  const eligible = (record: ReportRecord) => { const current = reportSnapshot(record); return record.request.status === 'reported' && current !== undefined && ready.has(reportIdentity(current)) && !unavailable.includes(reportIdentity(current)) }
  const rowEligible = (row: ReportRow) => { const record = records.find(item => item.kind === row.snapshot.kind && item.request.id === row.snapshot.requestId); return record !== undefined && sameReport(row, record) && eligible(record) }
  const reason = (record: ReportRecord | undefined) => record === undefined ? text(['报告已不存在', 'Report no longer exists'])
    : record.request.status === 'acknowledged' ? text(['已经确认已阅', 'Already acknowledged']) : record.request.status !== 'reported' ? text(['尚无可确认的正式报告', 'No final report is ready for acknowledgement'])
      : text(['请在本窗口打开最新报告；影像或切片须成功显示', 'Open the latest report in this window; images or slides must display successfully'])
  const rows = writer.draft?.rows ?? [], selected = rows.filter(row => row.selected)
  const filtered = records.filter(item => item.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) && (filter === 'all' || (filter === 'unread' ? item.request.status === 'reported' : ['issued', 'accepted', 'in-progress'].includes(item.request.status))))
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / 10) - 1)), visible = filtered.slice(currentPage * 10, currentPage * 10 + 10)
  const choose = (items: ReportRecord[], checked: boolean) => writer.change(value => {
    let next = value.rows
    for (const record of items) {
      const current = reportSnapshot(record)
      if (!current || (checked && !eligible(record))) continue
      const old = next.find(row => row.snapshot.kind === record.kind && row.snapshot.requestId === record.request.id)
      if (!checked) next = next.map(row => row === old ? { ...row, selected: false } : row)
      else if (old && sameReport(old, record)) next = next.map(row => row === old ? { ...row, selected: true } : row)
      else next = [...next.filter(row => row !== old), { revision: newIdempotencyKey(), snapshot: current, selected: true }]
    }
    if (next.length > 20) throw new ReportSelectionLimit()
    return { ...value, rows: next }
  })
  const run = (plan: ReportRow[] | null) => {
    const token = generation.current; setReview(null)
    void writer.run(plan, row => {
      const current = live.current
      if (generation.current !== token || !current.open) return false
      if (!row) return true
      const record = current.records.find(item => item.kind === row.snapshot.kind && item.request.id === row.snapshot.requestId)
      return record !== undefined && sameReport(row, record) && record.request.status === 'reported' && current.ready.has(reportIdentity(row.snapshot)) && !current.unavailable.includes(reportIdentity(row.snapshot))
    }).finally(() => { generation.current++; setReady(new Set()); setSelectedId(null) })
  }
  const unreadCount = records.filter(item => item.request.status === 'reported').length
  const readerLabel = unreadCount >= 2 ? text(['连续阅读报告', 'Read reports continuously']) : text(['查看报告', 'View reports'])
  return <>
    {children ? children(id => { generation.current++; setReady(new Set()); setSelectedId(id ?? null); setOpen(true) })
      : records.length === 0 && !writer.draft?.intent && !writer.error ? null : <Button aria-label={readerLabel} className="h-auto min-h-8 max-w-full flex-wrap whitespace-normal" variant="outline" onClick={() => { generation.current++; setReady(new Set()); setOpen(true) }}>{readerLabel}{unreadCount === 0 ? null : <Badge variant="secondary">{unreadCount}{text([' 份待阅', ' unread'])}</Badge>}</Button>}
    <Dialog pending={writer.busy} open={open} onOpenChange={value => { if (!value) close() }}><DialogContent showCloseButton={false} className="max-w-[min(94vw,90rem)]">
      <DialogHeader className="pr-4"><div className="flex items-start justify-between gap-3"><DialogTitle>{review ? text(['报告已阅核对', 'Review report acknowledgements']) : text(['报告阅读与已阅确认', 'Read and acknowledge reports'])}</DialogTitle><DialogClose render={<Button size="sm" variant="ghost" />}>{text(['关闭阅读窗口', 'Close reading window'])}</DialogClose></div><DialogDescription>{context.patientName}{text([' · 同患者同次就诊。打开报告不会自动确认已阅。', ' · This patient and encounter. Opening a report does not acknowledge it.'])}</DialogDescription></DialogHeader>
      {summary && onReview && !readOnly && !writer.busy && <div className="mx-4 mt-2">
        <ReportDraftFeedback summary={summary} zh={locale === 'zh-CN'} onReview={() => { close(); onReview() }} />
      </div>}
      <div className="min-h-0 overflow-y-auto p-4">
        {readOnly ? <p className="text-sm">{text(['当前就诊只读，可查看报告和查询原回执。', 'This encounter is read-only. You can view reports and query original receipts.'])}</p> : null}
        {writer.error ? <Alert variant="destructive"><AlertTitle>{text(['待确认清单存储不可用', 'Pending-list storage unavailable'])}</AlertTitle><AlertDescription>{text(messageCopy.storage)}<Button size="sm" variant="outline" onClick={writer.reload}>{text(['重新读取清单', 'Reload pending list'])}</Button></AlertDescription></Alert> : null}
        {writer.message ? <p role="status" className="py-2 text-sm">{text(messageCopy[writer.message])}</p> : null}
        {writer.draft?.intent ? <Alert><AlertTitle>{text(['原已阅结果待查明', 'Original acknowledgement result unknown'])}</AlertTitle><AlertDescription><Button data-agent-confirm={text(['恢复原已阅', 'Recover original acknowledgement'])} disabled={writer.busy || writer.error} onClick={() => run(null)}>{text(['恢复原已阅', 'Recover original acknowledgement'])}</Button></AlertDescription></Alert> : null}
        {review ? <section className="space-y-3"><p>{text(['仅确认以下明确选择且本轮已阅读的报告。', 'Confirm only these explicitly selected reports read during this session.'])}</p>{review.map(row => <article className="rounded-lg border p-3" key={row.revision}><strong>{records.find(record => record.kind === row.snapshot.kind && record.request.id === row.snapshot.requestId)?.title ?? row.snapshot.title}</strong><p>{formatClinicalDateTime(row.snapshot.issuedAt, locale)} · {text(['第', 'Revision '])}{row.snapshot.revisionNumber}{text(['版', ''])}</p>{rowEligible(row) ? null : <p className="text-destructive">{text(messageCopy.changed)}</p>}</article>)}<div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => setReview(null)}>{text(['返回阅读', 'Back to reading'])}</Button><Button data-agent-confirm={text(['确认选中报告已阅', 'Confirm selected reports acknowledged'])} disabled={blocked || review.some(row => !rowEligible(row))} onClick={() => run(review)}>{text(['确认选中报告已阅', 'Confirm selected reports acknowledged'])}</Button></div></section>
          : <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(14rem,1fr)_minmax(0,2fr)_minmax(14rem,1fr)]">
            <section aria-label={text(['报告列表', 'Report list'])} className="min-w-0 space-y-3">
              {records.length === 0 ? null : <p className="text-sm">{text(['全部申请', 'All requests'])} {records.length}{unreadCount === 0 ? null : <> · {text(['待阅', 'Unread'])} {unreadCount}</>}</p>}
              <Input aria-label={text(['搜索报告', 'Search reports'])} value={query} onChange={event => { setQuery(event.target.value); setPage(0) }} />
              <ToggleGroup aria-label={text(['筛选报告', 'Filter reports'])} size="sm" variant="outline" className="flex-wrap" value={[filter]} onValueChange={values => { const value = values[0]; if (value === 'all' || value === 'unread' || value === 'progress') { setFilter(value); setPage(0) } }}><ToggleGroupItem value="all">{text(['全部', 'All'])}</ToggleGroupItem><ToggleGroupItem value="unread">{text(['待阅', 'Unread'])}</ToggleGroupItem><ToggleGroupItem value="progress">{text(['进行中', 'In progress'])}</ToggleGroupItem></ToggleGroup>
              <Button data-agent-responsibility="" size="sm" variant="outline" disabled={blocked} onClick={() => choose(visible.filter(eligible), true)}>{text(['全选本页可确认报告', 'Select eligible reports on this page'])}</Button>
              {visible.length === 0 ? <p>{text(['没有匹配的报告', 'No matching reports'])}</p> : <ul className="space-y-2">{visible.map(record => <li key={reportRecordId(record)} className="space-y-2 rounded-lg border p-2"><Button className="h-auto w-full justify-start whitespace-normal text-left" variant={selectedId === reportRecordId(record) ? 'secondary' : 'ghost'} disabled={!record.request.report} aria-label={`${text(['打开报告：', 'Open report: '])}${record.title}`} onClick={() => setSelectedId(reportRecordId(record))}>{record.title}</Button><Field orientation="horizontal"><Checkbox aria-label={`${text(['选择已阅：', 'Select acknowledgement: '])}${record.title}`} checked={rows.some(row => row.selected && sameReport(row, record))} disabled={blocked || !eligible(record)} onCheckedChange={checked => choose([record], checked)} /><FieldLabel>{text(['确认已阅', 'Acknowledge'])}</FieldLabel></Field><p className="text-xs text-muted-foreground">{eligible(record) ? text(['本轮已阅读，可选择', 'Read this session; eligible for selection']) : reason(record)}</p></li>)}</ul>}
              <div className="flex flex-wrap items-center gap-2"><Button size="sm" variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{text(['上一页报告', 'Previous reports page'])}</Button><span className="text-xs">{currentPage + 1}/{Math.max(1, Math.ceil(filtered.length / 10))} · {text(['每页10项', '10 per page'])}</span><Button size="sm" variant="outline" disabled={(currentPage + 1) * 10 >= filtered.length} onClick={() => setPage(currentPage + 1)}>{text(['下一页报告', 'Next reports page'])}</Button></div>
            </section>
            <section className="min-w-0 rounded-lg border p-3">{selectedRecord && shownIdentity ? <ReportPreview key={shownIdentity} record={selectedRecord} locale={locale} onReady={onReady} /> : <p className="text-sm text-muted-foreground">{text(['请从列表打开一份报告，全文在此显示。', 'Open a report from the list to display its full content here.'])}</p>}</section>
            <section role="region" aria-label={text(['报告完整待确认清单', 'Complete pending report acknowledgements'])} className="min-w-0 space-y-3">
              <h3 className="text-sm font-semibold">{text(['待确认', 'Pending'])}{rows.length === 0 ? null : ` ${rows.length}/20`}{selected.length === 0 ? null : <> · {text(['已选', 'Selected'])} {selected.length}</>}</h3>
              <div className="flex flex-wrap gap-2"><Button size="sm" disabled={blocked || selected.length === 0 || selected.some(row => !rowEligible(row))} onClick={() => setReview(structuredClone(selected))}>{text(['核对选中报告', 'Review selected reports'])}</Button><Button size="sm" variant="outline" disabled={blocked || selected.length === 0} onClick={() => writer.change(value => ({ ...value, rows: value.rows.map(row => ({ ...row, selected: false })) }))}>{text(['清空已阅选择', 'Clear acknowledgement selection'])}</Button><Button size="sm" variant="outline" disabled={writer.busy || writer.draft?.intent != null || rows.length === 0 && !writer.error} onClick={() => setDiscard(true)}>{text(['丢弃已阅清单', 'Discard acknowledgement list'])}</Button></div>
              {discard ? <Alert><AlertTitle>{text(['确认丢弃待确认清单', 'Confirm discarding the pending list'])}</AlertTitle><AlertDescription>{text(['仅移除待办，不删除报告或正式已阅记录。', 'This removes pending items without deleting reports or acknowledgements.'])}<Button data-agent-responsibility="" disabled={writer.busy || writer.draft?.intent != null} onClick={() => { if (writer.discard()) setDiscard(false) }}>{text(['确认丢弃', 'Confirm discard'])}</Button><Button data-agent-responsibility="" variant="outline" onClick={() => setDiscard(false)}>{text(['保留清单', 'Keep list'])}</Button></AlertDescription></Alert> : null}
              {rows.map(row => { const record = records.find(item => item.kind === row.snapshot.kind && item.request.id === row.snapshot.requestId); return <div className="space-y-2 rounded-lg border p-2" key={row.revision}><Field orientation="horizontal"><Checkbox aria-label={`${text(['待确认已阅：', 'Pending acknowledgement: '])}${record?.title ?? row.snapshot.title}`} checked={row.selected} disabled={blocked || !rowEligible(row)} onCheckedChange={checked => writer.change(value => ({ ...value, rows: value.rows.map(item => item.revision === row.revision ? { ...item, selected: checked } : item) }))} /><FieldLabel>{record?.title ?? row.snapshot.title}</FieldLabel></Field>{!rowEligible(row) ? <p className="text-xs text-muted-foreground">{sameReport(row, record) ? reason(record) : text(['报告版本或申请已变化，请重新阅读并核对', 'The report revision or request changed. Reopen and review it.'])}</p> : null}{record && !sameReport(row, record) ? <Button size="sm" variant="outline" disabled={blocked || !eligible(record)} onClick={() => choose([record], true)}>{text(['重新核对此报告', 'Review this report again'])}</Button> : null}<Button size="sm" variant="ghost" disabled={blocked} aria-label={`${text(['移除已阅：', 'Remove acknowledgement: '])}${record?.title ?? row.snapshot.title}`} onClick={() => writer.change(value => ({ ...value, rows: value.rows.filter(item => item.revision !== row.revision) }))}>{text(['移除项目', 'Remove item'])}</Button></div> })}
            </section>
          </div>}
        {writer.draft?.results.length ? <section role="region" aria-label={text(['报告已阅逐项结果', 'Report acknowledgement results'])} className="mt-4 space-y-2 rounded-lg border p-3"><p role="status">{writer.busy ? text(['办理中', 'Processing']) : writer.draft.intent ? text(['已停止，原结果待查明', 'Stopped; original result unknown']) : text(['本次办理已结束', 'This attempt has finished'])} · {text(['成功', 'Succeeded'])} {writer.draft.results.filter(item => item.status === 'success').length}/{writer.draft.results.length}</p>{writer.draft.results.map(item => <p key={item.revision} className="text-sm">{records.find(record => record.kind === item.kind && record.request.id === item.requestId)?.title ?? item.title}{text(['：', ': '])}{item.status === 'rejected' && item.failure ? getWorkspaceErrorMessage(new ApiClientError(item.failure.status, item.failure.code, '', item.failure.conflict, undefined, item.failure.reason), getWorkspaceMessages(locale), text(outcomeCopy.rejected)) : text(outcomeCopy[item.status])}</p>)}</section> : null}
      </div>
    </DialogContent></Dialog>
  </>
}
