import { useEffect, useRef, useState } from 'react'
import type { z } from 'zod'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import type { inpatientSurgeryExecutionSchema } from '@clinmesh/contracts/inpatient-surgery'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { RotateCcwIcon, XIcon } from 'lucide-react'
import { InpatientItemRow } from '../../shell/inpatient-layout.tsx'
import { InpatientPrimaryAction } from '../../shell/inpatient-workspace-actions.tsx'
import { WorkspaceActionBar } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ApiClientError } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { indicationLabel } from './laboratory-indication.ts'
import { goldenCaseUnprepopulatedErrorMessage, laboratoryGenerationErrorMessage } from './laboratory-generation-error.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { canReviewInvestigationAction, investigationActionEntries, investigationActionName, investigationActionUnavailable,
  sameInvestigationActionSnapshot, useInvestigationActionDrafts, type InvestigationAction, type InvestigationActionFacts, type InvestigationActionSnapshot } from './inpatient-investigation-action-drafts.ts'

type Props = { admission: InpatientAdmission; session: SessionContext; locale: WorkspaceLocale; write: ReturnType<typeof useInpatientWriteIntent>;
  data: InvestigationActionFacts; surgeries?: readonly z.infer<typeof inpatientSurgeryExecutionSchema>[] | undefined; refresh: () => Promise<InvestigationActionFacts | undefined>; loading: boolean }

type ActionDraftHandle = ReturnType<typeof useInvestigationActionDrafts>

function hasPendingBatchState(batch: ActionDraftHandle) {
  return batch.failed || batch.busy || batch.rows.length > 0
    || batch.items.some(item => item.status === 'unknown' || item.status === 'failed' || item.status === 'ready')
}

export function InpatientInvestigationActionBatch(props: Props) {
  const { admission, session, locale, write, data, surgeries, refresh, loading } = props
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const cancelBatch = useInvestigationActionDrafts({
    scope: { accountId: session.user.id, actor: session.actor, patientId: admission.patientId, admissionId: admission.id, action: 'cancel' },
    session, write, refresh,
  })
  const retryBatch = useInvestigationActionDrafts({
    scope: { accountId: session.user.id, actor: session.actor, patientId: admission.patientId, admissionId: admission.id, action: 'retry' },
    session, write, refresh,
  })
  const [batchAction, setBatchAction] = useState<InvestigationAction | null>(null)
  const [singleReview, setSingleReview] = useState<{ action: InvestigationAction; snapshot: InvestigationActionSnapshot } | null>(null)
  const [singleChecking, setSingleChecking] = useState(false)
  const [singleNotice, setSingleNotice] = useState('')
  const currentRef = useRef({ admission, session })
  currentRef.current = { admission, session }
  const scopeKey = `${session.user.id}:${JSON.stringify(session.actor)}:${admission.id}`
  useEffect(() => {
    setBatchAction(null)
    setSingleReview(null)
    setSingleNotice('')
  }, [scopeKey])

  const entries = investigationActionEntries(data).filter(entry => !entry.request.report)
  const cancellableCount = admission.status === 'admitted' ? entries.filter(entry => !investigationActionUnavailable(entry, 'cancel')).length : 0
  const retryableCount = admission.status === 'admitted' ? entries.filter(entry => !investigationActionUnavailable(entry, 'retry')).length : 0
  const forcedAction: InvestigationAction | null = hasPendingBatchState(cancelBatch) ? 'cancel' : hasPendingBatchState(retryBatch) ? 'retry' : null
  const activeBatchAction = batchAction ?? forcedAction
  const batches = { cancel: cancelBatch, retry: retryBatch }
  const completedBanners = (['cancel', 'retry'] as const).filter(action => !hasPendingBatchState(batches[action]) && batches[action].items.length > 0)

  if (entries.length === 0 && activeBatchAction === null && completedBanners.length === 0) {
    return null
  }

  const guard = () => currentRef.current.admission.id === admission.id && currentRef.current.admission.status === 'admitted'
    && currentRef.current.session.user.id === session.user.id && JSON.stringify(currentRef.current.session.actor) === JSON.stringify(session.actor)

  const stateLabel = (snapshot: InvestigationActionSnapshot) => ({
    issued: snapshot.sent ? t('已送检，待受理', 'Sent, awaiting acceptance') : t('待送检', 'Awaiting dispatch'),
    accepted: t('已受理', 'Accepted'),
    'in-progress': t('执行中', 'In progress'),
    'generation-failed': t('结果生成失败', 'Generation failed'),
    cancelled: t('已取消', 'Cancelled'),
    reported: t('报告已签发', 'Report issued'),
    acknowledged: t('报告已阅', 'Report acknowledged'),
  }[snapshot.request.status] ?? snapshot.request.status)

  const confirmSingle = async () => {
    if (!singleReview || singleChecking || loading || admission.status !== 'admitted' || !guard()) return
    const targetBatch = batches[singleReview.action]
    if (targetBatch.blocked) return
    setSingleChecking(true)
    setSingleNotice('')
    try {
      const fresh = await refresh()
      if (!guard()) return
      if (!fresh || !canReviewInvestigationAction(singleReview.snapshot, fresh, singleReview.action) || !targetBatch.prepareSingle(fresh, singleReview.snapshot)) {
        setSingleNotice(t('申请内容或状态已变化，请返回重新核对，本次未发送。', 'This request changed. Return to review; nothing was sent.'))
        return
      }
      setSingleReview(null)
      void targetBatch.start(guard)
    } catch {
      setSingleNotice(t('最新申请读取失败，请重试。', 'Current requests could not be loaded. Retry again.'))
    } finally {
      setSingleChecking(false)
    }
  }

  if (activeBatchAction !== null) {
    const canExit = forcedAction === null && !cancelBatch.busy && !retryBatch.busy
    return <section aria-label={t('检查申请集中办理', 'Investigation actions')} className="flex min-w-0 flex-col gap-3 rounded-lg border bg-muted/30 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ToggleGroup aria-label={t('检查申请办理动作', 'Investigation action')} value={[activeBatchAction]} variant="outline" size="sm" disabled={write.blocked}
          onValueChange={values => { if (values[0] === 'cancel' || values[0] === 'retry') setBatchAction(values[0]) }}>
          <ToggleGroupItem value="cancel">{t('取消申请', 'Cancel requests')}</ToggleGroupItem>
          <ToggleGroupItem value="retry">{t('失败重试', 'Retry failures')}</ToggleGroupItem>
        </ToggleGroup>
        {canExit ? (
          <Button onClick={() => setBatchAction(null)} size="xs" type="button" variant="secondary">
            {t('退出批量', 'Exit batch')}
          </Button>
        ) : null}
      </div>
      <ActionList
        key={`${scopeKey}:${activeBatchAction}`}
        {...props}
        action={activeBatchAction}
        batch={batches[activeBatchAction]}
      />
    </section>
  }

  const singleBlocked = write.blocked || loading || admission.status !== 'admitted' || cancelBatch.blocked || retryBatch.blocked
  return <section aria-label={t('检查申请集中办理', 'Investigation actions')} className="flex min-w-0 flex-col gap-2">
    {completedBanners.map(action => {
      const batch = batches[action]
      const isCancel = action === 'cancel'
      const label = isCancel ? t('取消申请', 'Cancel requests') : t('重新生成', 'Retry generation')
      return <section aria-label={t(`${label}逐项结果`, `${label} outcomes`)} className="flex flex-col gap-1 rounded-md border bg-muted/40 px-3 py-2 text-xs" key={action}>
        <div className="flex items-center justify-between gap-2">
          <p className="flex flex-wrap items-center gap-1.5 font-medium">
            <span role="status">{isCancel ? t('已完成取消申请', 'Cancellation completed') : t('已提交重新生成', 'Generation retries submitted')}</span>
            <span className="text-muted-foreground">· {t(`成功 ${batch.items.filter(item => item.status === 'success').length}/${batch.items.length}`, `${batch.items.filter(item => item.status === 'success').length}/${batch.items.length} succeeded`)}</span>
          </p>
          <Button aria-label={t('关闭办理结果', 'Dismiss outcomes')} onClick={() => batch.clear()} size="xs" type="button" variant="ghost">
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
        {batch.items.map(item => <p className="text-muted-foreground" key={item.row.revision}>{investigationActionName(item.row.snapshot)}：{isCancel ? t('申请已取消', 'Request cancelled') : t('已提交重新生成，等待报告', 'Retry submitted; awaiting report')}</p>)}
      </section>
    })}
    {entries.length > 0 ? (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h4 className="text-xs font-medium text-muted-foreground">{t('在途与待处理申请', 'Pending & in-progress requests')}</h4>
            <span className="text-xs text-muted-foreground tabular-nums">{entries.length}</span>
          </div>
          {admission.status === 'admitted' && (cancellableCount > 0 || retryableCount > 0) ? (
            <div className="flex flex-wrap items-center gap-1">
              {cancellableCount > 0 ? (
                <Button disabled={loading} onClick={() => setBatchAction('cancel')} size="xs" type="button" variant="ghost">
                  {t('批量取消', 'Batch cancel')}
                </Button>
              ) : null}
              {retryableCount > 0 ? (
                <Button disabled={loading} onClick={() => setBatchAction('retry')} size="xs" type="button" variant="ghost">
                  {t('批量重试', 'Batch retry')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex flex-col">
          {entries.map(snapshot => {
            const name = investigationActionName(snapshot)
            const canCancel = !singleBlocked && !investigationActionUnavailable(snapshot, 'cancel')
            const canRetry = !singleBlocked && !investigationActionUnavailable(snapshot, 'retry')
            return <InpatientItemRow
              key={snapshot.request.id}
              title={name}
              badge={<span className="text-xs text-muted-foreground">{snapshot.kind === 'examination' ? t('功能检查', 'Functional examination') : snapshot.kind === 'imaging' ? t('检查', 'Imaging') : t('检验', 'Laboratory')}</span>}
              metadata={<>
                {snapshot.request.surgeryExecutionId ? <span>{t('术后复查 · ', 'Postoperative recheck · ')}{surgeries?.find(item => item.id === snapshot.request.surgeryExecutionId)?.actualProcedure.coding.display ?? t('已关联手术', 'Linked procedure')}</span> : null}
                <span>{t('指征：', 'Indication: ')}{snapshot.kind === 'laboratory' ? indicationLabel(snapshot.request.indicationCode, getWorkspaceMessages(locale)) : snapshot.request.indication}</span>
              </>}
              actions={<>
                <Badge variant={snapshot.request.status === 'generation-failed' ? 'warning' : 'outline'}>{stateLabel(snapshot)}</Badge>
                {canRetry ? (
                  <Button aria-label={t(`重新生成：${name}`, `Retry: ${name}`)} onClick={() => { setSingleNotice(''); setSingleReview({ action: 'retry', snapshot }) }} size="xs" type="button" variant="outline">
                    <RotateCcwIcon aria-hidden="true" data-icon="inline-start" />
                    {t('重试', 'Retry')}
                  </Button>
                ) : null}
                {canCancel ? (
                  <Button aria-label={t(`取消申请：${name}`, `Cancel: ${name}`)} className="text-muted-foreground hover:text-destructive" onClick={() => { setSingleNotice(''); setSingleReview({ action: 'cancel', snapshot }) }} size="xs" type="button" variant="ghost">
                    {t('取消', 'Cancel')}
                  </Button>
                ) : null}
              </>}
            >
              {snapshot.request.generationError ? (
                <p className="text-xs text-muted-foreground">{snapshot.kind === 'laboratory'
                  ? laboratoryGenerationErrorMessage(snapshot.request.generationError.code, locale, snapshot.request.generationError.message)
                  : (goldenCaseUnprepopulatedErrorMessage(snapshot.request.generationError.code, locale, snapshot.request.generationError.message)
                    ?? t('本次检查未取得结果，未生成报告；请核查后重试或取消申请。', 'No result or report was produced. Review the request, then retry or cancel it.'))}</p>
              ) : null}
            </InpatientItemRow>
          })}
        </div>
      </>
    ) : null}
    <Dialog pending={singleChecking} open={singleReview !== null} onOpenChange={open => { if (!open) setSingleReview(null) }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{singleReview?.action === 'retry' ? t('重试结果生成', 'Retry result generation') : t('取消检查申请', 'Cancel investigation request')}</DialogTitle>
          <DialogDescription>{admission.patientName} · {t('本次住院', 'Current admission')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 p-4">
          {singleNotice ? <Alert variant="destructive"><AlertDescription>{singleNotice}</AlertDescription></Alert> : null}
          {singleReview === null ? null : (
            <article className="flex flex-col gap-1 rounded-md border p-3 text-sm">
              <strong className="break-words">{investigationActionName(singleReview.snapshot)}</strong>
              <p className="text-xs text-muted-foreground">
                {stateLabel(singleReview.snapshot)}
                {singleReview.action === 'cancel' ? ` · ${t('取消理由：不再需要', 'Cancellation reason: no longer needed')}` : ` · ${t('重新提交生成，报告仍需等待签发', 'Resubmit generation; report still awaits issuance')}`}
              </p>
            </article>
          )}
          <p className="text-xs text-muted-foreground">{singleReview?.action === 'retry'
            ? t('只提交重新生成请求，不将重试视为报告已签发。', 'Submits a generation retry; does not mark the report as issued.')
            : t('取消申请不等于退款，既有费用和记录按原规则保留。', 'Cancellation does not refund payments; existing records remain.')}</p>
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>{t('返回', 'Back')}</DialogClose>
          <Button disabled={singleChecking || singleBlocked} onClick={() => { void confirmSingle() }} type="button" variant={singleReview?.action === 'cancel' ? 'destructive' : 'default'}>
            {singleReview?.action === 'retry' ? t('确认重新生成', 'Confirm retry') : t('确认取消申请', 'Confirm cancellation')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
}

function ActionList({ admission, session, locale, write, data, surgeries, refresh, loading, action, batch }: Props & { action: InvestigationAction; batch: ActionDraftHandle }) {
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en, cancel = action === 'cancel'
  const label = cancel ? t('取消申请', 'Cancel requests') : t('重新生成', 'Retry generation')
  const [search, setSearch] = useState(''), [page, setPage] = useState(0), [review, setReview] = useState<InvestigationActionSnapshot[] | null>(null)
  const [checking, setChecking] = useState(false), [notice, setNotice] = useState(''), [discard, setDiscard] = useState(false)
  const selected = batch.rows.filter(row => row.selected), unknown = batch.items.some(item => item.status === 'unknown')
  const current = useRef({ admission, session, selected })
  current.current = { admission, session, selected }
  const guard = () => current.current.admission.id === admission.id && current.current.admission.status === 'admitted'
    && current.current.session.user.id === session.user.id && JSON.stringify(current.current.session.actor) === JSON.stringify(session.actor)
  const disabled = batch.blocked || checking || loading || admission.status !== 'admitted'
  const entries = investigationActionEntries(data).filter(entry => !entry.request.report)
  const filtered = entries.filter(entry => investigationActionName(entry).toLowerCase().includes(search.toLowerCase()))
  const pages = Math.max(1, Math.ceil(filtered.length / 10)), shownPage = Math.min(page, pages - 1), visible = filtered.slice(shownPage * 10, (shownPage + 1) * 10)
  const state = (snapshot: InvestigationActionSnapshot) => ({ issued: snapshot.sent ? t('已送检，待受理', 'Sent, awaiting acceptance') : t('待送检', 'Awaiting dispatch'),
    accepted: t('已受理', 'Accepted'), 'in-progress': t('执行中', 'In progress'), 'generation-failed': t('结果生成失败', 'Generation failed'), cancelled: t('已取消', 'Cancelled'),
    reported: t('报告已签发', 'Report issued'), acknowledged: t('报告已阅', 'Report acknowledged') }[snapshot.request.status])
  const reason = (snapshot: InvestigationActionSnapshot) => admission.status !== 'admitted' ? t('当前住院已不可办理', 'Admission is no longer writable')
    : investigationActionUnavailable(snapshot, action) ? cancel ? snapshot.sent && snapshot.request.status === 'issued'
      ? t('已送检，不能取消；请继续完成检查', 'Already dispatched; continue the investigation') : t('当前状态不允许取消', 'This state cannot be cancelled')
      : ['INVESTIGATION_TRUTH_INCOMPATIBLE', 'INVESTIGATION_UNSUPPORTED'].includes(snapshot.request.generationError?.code ?? '')
        ? t('来源不相容或不支持，不能重试；可核查后取消', 'Unsupported source; review and cancel if needed') : t('仅可重试允许重新生成的失败申请', 'Only eligible generation failures can be retried') : undefined
  const failureReason = (error?: { code: string }) => error?.code === 'INVESTIGATION_REVIEW_CHANGED'
    ? t('申请内容或状态已变化，请重新核对；该项未发送。', 'This request changed. Review it again; this item was not sent.')
    : getWorkspaceErrorMessage(new ApiClientError(0, error?.code ?? '', ''), getWorkspaceMessages(locale))
  const details = (snapshot: InvestigationActionSnapshot) => <div className="flex flex-col gap-1 text-xs text-muted-foreground">
    <span>{snapshot.kind === 'laboratory' ? t('检验', 'Laboratory') : snapshot.kind === 'examination' ? t('功能检查', 'Functional examination') : t('检查', 'Imaging')} · {state(snapshot)}</span>
    {snapshot.request.surgeryExecutionId ? <span>{t('术后复查 · ', 'Postoperative recheck · ')}{surgeries?.find(item => item.id === snapshot.request.surgeryExecutionId)?.actualProcedure.coding.display ?? t('已关联手术', 'Linked procedure')}</span> : null}
    <span>{t('申请指征：', 'Indication: ')}{snapshot.kind === 'laboratory'
      ? indicationLabel(snapshot.request.indicationCode, getWorkspaceMessages(locale)) : snapshot.request.indication}</span>
    {snapshot.request.generationError ? <span>{snapshot.kind === 'laboratory'
      ? laboratoryGenerationErrorMessage(snapshot.request.generationError.code, locale, snapshot.request.generationError.message)
      : (goldenCaseUnprepopulatedErrorMessage(snapshot.request.generationError.code, locale, snapshot.request.generationError.message)
          ?? t('本次检查未取得结果，未生成报告；请核查后重试或取消申请。', 'No result or report was produced. Review the request, then retry or cancel it.'))}</span> : null}
    {cancel ? <span>{t('取消理由：不再需要', 'Cancellation reason: no longer needed')}</span> : null}
  </div>
  const select = (snapshots: InvestigationActionSnapshot[], checked: boolean) => {
    if (!batch.select(snapshots, checked)) setNotice(t('每次最多保留20条，或当前操作尚未完成；原清单已保留。', 'Up to 20 requests, and the original operation must be resolved. The list is retained.'))
    else setNotice('')
  }
  const confirm = async () => {
    if (disabled || !review || !guard()) return
    setChecking(true); setNotice('')
    try {
      const fresh = await refresh()
      if (!guard()) return
      if (!fresh || review.length !== current.current.selected.length || review.some(snapshot => !canReviewInvestigationAction(snapshot, fresh, action)
        || !current.current.selected.some(row => sameInvestigationActionSnapshot(row.snapshot, snapshot))) || !batch.prepare(fresh)) {
        setNotice(t('申请内容、状态或所选清单已变化；请返回逐项重新核对，本次未发送。', 'Requests or the selected list changed. Return to review; nothing was sent.'))
        return
      }
      setReview(null); void batch.start(guard)
    } catch { setNotice(t('最新申请读取失败，请重试；原清单已保留。', 'Current requests could not be loaded. The list is retained.')) }
    finally { setChecking(false) }
  }
  const complete = !batch.busy && !batch.rows.length && batch.items.length > 0 && batch.items.every(item => item.status === 'success')
  const actionBar = <WorkspaceActionBar tone={complete ? 'complete' : disabled || !selected.length ? 'blocked' : 'normal'}
    ariaLabel={cancel ? t('集中取消申请操作', 'Request cancellation actions') : t('集中重新生成操作', 'Generation retry actions')}
    summary={complete ? <span role="status">{cancel ? t('已完成取消申请', 'Cancellation completed') : t('已提交重新生成', 'Generation retries submitted')}</span> : t(`已选 ${selected.length} 条${label}`, `${selected.length} requests selected`)}
    reason={cancel ? t('取消申请不等于退款，既有费用和记录按原规则保留。', 'Cancellation does not refund payments; existing records remain.') : t('只提交重新生成请求，报告仍需等待签发。', 'Submit generation retries; reports still require issuance.')}
    action={complete ? undefined : unknown ? <Button disabled={batch.busy || batch.failed || loading || !guard()} onClick={() => { void batch.recover(guard) }}>{t(`恢复原${label}`, `Recover original ${label}`)}</Button>
      : <Button disabled={disabled || !selected.length} onClick={() => { setNotice(''); setReview(selected.map(row => row.snapshot)) }}>{t(`集中${label}`, `Review ${label}`)}</Button>} />
  return <>
    <p className="text-xs text-muted-foreground">{t('同患者同次住院 · 每次最多20条 · 每页10条', 'Same patient and admission · Up to 20 requests · 10 per page')}</p>
    {batch.failed ? <Alert variant="destructive"><AlertDescription>{t('待处理清单无法可靠读取或保存，已阻止发送；请先核查原操作。', 'The list cannot be read or saved reliably. Resolve the original operation before sending.')}</AlertDescription></Alert> : null}
    {notice && !review ? <Alert><AlertDescription>{notice}</AlertDescription></Alert> : null}
    <div className="flex flex-wrap items-center gap-2"><Input className="min-w-0 flex-1 basis-48" aria-label={t('搜索待处理检查申请', 'Search investigation requests')} value={search} onChange={event => { setSearch(event.currentTarget.value); setPage(0) }} />
      <Button variant="outline" size="sm" disabled={disabled || !visible.some(entry => !reason(entry))} onClick={() => select(visible.filter(entry => !reason(entry)), true)}>{t(`全选本页可${label}`, `Select eligible ${label} on this page`)}</Button>
      <Button variant="ghost" size="sm" disabled={disabled || !selected.length} onClick={() => batch.deselectAll()}>{t('清空选择', 'Clear selection')}</Button>
      {pages > 1 ? <><span className="text-xs tabular-nums">{shownPage + 1}/{pages}</span><Button variant="ghost" size="sm" disabled={!shownPage} onClick={() => setPage(shownPage - 1)}>{t('上一页', 'Previous page')}</Button><Button variant="ghost" size="sm" disabled={shownPage + 1 >= pages} onClick={() => setPage(shownPage + 1)}>{t('下一页', 'Next page')}</Button></> : null}
    </div>
    {visible.map(snapshot => <article key={snapshot.request.id} className="flex min-w-0 flex-col gap-1 border-b py-2"><label className="flex min-w-0 items-start gap-2">
      <Checkbox aria-label={t(`选择${label}：${investigationActionName(snapshot)}`, `Select ${label}: ${investigationActionName(snapshot)}`)} disabled={disabled || !!reason(snapshot)} checked={batch.rows.some(row => row.snapshot.request.id === snapshot.request.id && row.selected)} onCheckedChange={checked => select([snapshot], checked)} />
      <strong className="min-w-0 break-words text-sm">{investigationActionName(snapshot)}</strong></label>{details(snapshot)}{reason(snapshot) ? <p className="text-xs text-muted-foreground">{reason(snapshot)}</p> : null}</article>)}
    {!entries.length ? <p className="text-xs text-muted-foreground">{t('暂无待处理检查申请；报告在下方阅读。', 'No requests to process. Read available reports below.')}</p> : !visible.length ? <p className="text-xs text-muted-foreground">{t('没有匹配的申请。', 'No matching requests.')}</p> : null}
    {batch.rows.length || batch.failed ? <section aria-label={t(`${label}待处理清单`, `${label} list`)} className="flex min-w-0 flex-col gap-2 border-t pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-sm font-semibold">{t(`待处理清单（${batch.rows.length}/20）· 已选 ${selected.length} 条`, `List (${batch.rows.length}/20) · ${selected.length} selected`)}</h4><Button variant="ghost" size="sm" disabled={batch.busy || unknown || write.blocked} onClick={() => setDiscard(true)}>{t('丢弃待处理清单', 'Discard list')}</Button></div>
      {batch.rows.map(row => { const fresh = investigationActionEntries(data).find(entry => entry.request.id === row.snapshot.request.id), changed = !canReviewInvestigationAction(row.snapshot, data, action); return <article key={row.snapshot.request.id} className="flex min-w-0 flex-col gap-1 border-b py-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><label className="flex min-w-0 items-start gap-2"><Checkbox aria-label={t(`待处理选择：${investigationActionName(row.snapshot)}`, `List selection: ${investigationActionName(row.snapshot)}`)} disabled={disabled} checked={row.selected} onCheckedChange={checked => select([row.snapshot], checked)} /><strong className="break-words text-sm">{investigationActionName(row.snapshot)}</strong></label><Button variant="ghost" size="sm" disabled={disabled} onClick={() => batch.remove(row.snapshot.request.id)}>{t(`移除：${investigationActionName(row.snapshot)}`, `Remove: ${investigationActionName(row.snapshot)}`)}</Button></div>
        {details(row.snapshot)}{changed ? <p className="text-xs">{t('申请内容或状态已变化，须重新核对后办理。', 'This request changed. Review it again before processing.')}</p> : null}
        {changed && fresh && !reason(fresh) ? <Button variant="outline" size="sm" disabled={disabled} onClick={() => select([fresh], row.selected)}>{t(`更新核对：${investigationActionName(row.snapshot)}`, `Update review: ${investigationActionName(row.snapshot)}`)}</Button> : null}
      </article> })}
    </section> : null}
    {batch.items.length ? <section aria-label={t(`${label}逐项结果`, `${label} outcomes`)} className="flex min-w-0 flex-col gap-1 text-sm"><h4 className="font-semibold">{t(`成功 ${batch.items.filter(item => item.status === 'success').length}/${batch.items.length}`, `${batch.items.filter(item => item.status === 'success').length}/${batch.items.length} succeeded`)}</h4>
      {batch.items.map(item => <p key={item.row.revision} className="break-words">{investigationActionName(item.row.snapshot)}：{item.status === 'success' ? cancel ? t('申请已取消', 'Request cancelled') : t('已提交重新生成，等待报告', 'Retry submitted; awaiting report')
        : item.status === 'unknown' ? t(`结果待确认，请恢复原${label}；后续未发送。`, `Result unknown; recover original ${label}. Later requests are paused.`) : item.status === 'failed' ? t(`办理失败：${failureReason(item.error)}；原清单保留。`, `Failed: ${failureReason(item.error)}. The list is retained.`) : t('尚未发送，请重新核对。', 'Not sent; review again.')}</p>)}
    </section> : null}
    {batch.rows.length || batch.items.length ? <InpatientPrimaryAction stage="investigations" priority={batch.rows.length || unknown ? 10 : -10} fallback={actionBar}>{actionBar}</InpatientPrimaryAction> : actionBar}
    <Dialog pending={checking} open={review !== null} onOpenChange={open => { if (!open) setReview(null) }}><DialogContent className="sm:max-w-[720px]"><DialogHeader><DialogTitle>{cancel ? t('集中取消检查申请', 'Review request cancellations') : t('集中重试结果生成', 'Review generation retries')}</DialogTitle><DialogDescription>{admission.patientName} · {t(`本次住院 · 已选 ${review?.length ?? 0} 条`, `Current admission · ${review?.length ?? 0} selected`)}</DialogDescription></DialogHeader>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">{notice ? <Alert variant="destructive"><AlertDescription>{notice}</AlertDescription></Alert> : null}{review?.map(snapshot => <article key={snapshot.request.id} className="flex min-w-0 flex-col gap-1 border-b pb-2"><strong className="break-words text-sm">{investigationActionName(snapshot)}</strong>{details(snapshot)}</article>)}<p className="text-xs text-muted-foreground">{cancel ? t('逐项取消申请；不撤销已有记录或自动退款。', 'Cancel requests individually; retain existing records without automatic refunds.') : t('逐项重新提交生成；不将重试视为报告已签发。', 'Retry generation individually; reports remain subject to issuance.')}</p></div>
      <DialogFooter><DialogClose render={<Button variant="outline" />}>{t('返回修改', 'Back')}</DialogClose><Button disabled={disabled} onClick={() => { void confirm() }}>{cancel ? t('确认取消申请', 'Confirm cancellation') : t('确认重新生成', 'Confirm retries')}</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={discard} onOpenChange={setDiscard}><DialogContent><DialogHeader><DialogTitle>{t('丢弃待处理清单', 'Discard list')}</DialogTitle><DialogDescription>{t('只丢弃本患者当前动作的未发送选择和结果展示，不撤销已完成的操作。', 'Discard this patient’s unsent selections and outcome display for this action. Completed operations remain.')}</DialogDescription></DialogHeader><DialogFooter><DialogClose render={<Button variant="outline" />}>{t('保留待处理清单', 'Keep list')}</DialogClose><Button disabled={batch.busy || unknown || write.blocked} onClick={() => { if (batch.clear()) setDiscard(false) }}>{t('确认丢弃', 'Confirm discard')}</Button></DialogFooter></DialogContent></Dialog>
  </>
}
