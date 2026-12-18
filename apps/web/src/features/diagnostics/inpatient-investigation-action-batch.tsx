import { useRef, useState } from 'react'
import type { z } from 'zod'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import type { inpatientSurgeryExecutionSchema } from '@clinmesh/contracts/inpatient-surgery'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@clinmesh/ui/components/dropdown-menu'
import { Input } from '@clinmesh/ui/components/input'
import { InpatientItemRow } from '../../shell/inpatient-layout.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ApiClientError } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { indicationLabel } from '../../shell/laboratory-indication.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { canReviewInvestigationAction, investigationActionEntries, investigationActionName, investigationActionUnavailable,
  sameInvestigationActionSnapshot, useInvestigationActionDrafts, type InvestigationAction, type InvestigationActionFacts, type InvestigationActionSnapshot } from './inpatient-investigation-action-drafts.ts'

type Props = { admission: InpatientAdmission; session: SessionContext; locale: WorkspaceLocale; write: ReturnType<typeof useInpatientWriteIntent>;
  data: InvestigationActionFacts; surgeries?: readonly z.infer<typeof inpatientSurgeryExecutionSchema>[] | undefined; refresh: () => Promise<InvestigationActionFacts | undefined>; loading: boolean }

export function InpatientInvestigationActionBatch(props: Props) {
  return <ActionList key={`${props.session.user.id}:${JSON.stringify(props.session.actor)}:${props.admission.patientId}:${props.admission.id}`} {...props} />
}

function ActionList({ admission, session, locale, write, data, surgeries, refresh, loading }: Props) {
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const scope = { accountId: session.user.id, actor: session.actor, patientId: admission.patientId, admissionId: admission.id }
  const cancelBatch = useInvestigationActionDrafts({ scope: { ...scope, action: 'cancel' }, session, write, refresh, facts: data })
  const retryBatch = useInvestigationActionDrafts({ scope: { ...scope, action: 'retry' }, session, write, refresh, facts: data })
  const [action, setAction] = useState<InvestigationAction>('cancel'), [selecting, setSelecting] = useState(false)
  const [search, setSearch] = useState(''), [page, setPage] = useState(0), [review, setReview] = useState<InvestigationActionSnapshot[] | null>(null)
  const [checking, setChecking] = useState(false), [notice, setNotice] = useState(''), [discard, setDiscard] = useState(false)
  const batch = action === 'cancel' ? cancelBatch : retryBatch, cancel = action === 'cancel', label = cancel ? t('取消申请', 'Cancel requests') : t('重新生成', 'Retry generation')
  const selected = batch.rows.filter(row => row.selected), unknown = cancelBatch.items.some(item => item.status === 'unknown') || retryBatch.items.some(item => item.status === 'unknown')
  const current = useRef({ admission, session, selected }); current.current = { admission, session, selected }
  const guard = () => current.current.admission.id === admission.id && current.current.admission.patientId === admission.patientId
    && current.current.admission.status === 'admitted' && current.current.admission.careTeamAccess?.canWrite !== false && !current.current.admission.careTeamAccess?.handoffReadonly
    && current.current.session.user.id === session.user.id && JSON.stringify(current.current.session.actor) === JSON.stringify(session.actor)
  const disabled = batch.blocked || checking || loading || !guard()
  const entries = data.admissionId === admission.id ? investigationActionEntries(data).filter(entry => !entry.request.report) : []
  const filtered = entries.filter(entry => investigationActionName(entry).toLowerCase().includes(search.toLowerCase()))
  const pages = Math.max(1, Math.ceil(filtered.length / 10)), shownPage = Math.min(page, pages - 1), visible = selecting ? filtered.slice(shownPage * 10, (shownPage + 1) * 10) : entries
  const eligible = (action: InvestigationAction) => entries.filter(entry => !investigationActionUnavailable(entry, action))
  const select = (snapshots: InvestigationActionSnapshot[], checked: boolean) => {
    setNotice(batch.select(snapshots, checked) ? '' : t('每次最多选择20条，请核对可处理记录。', 'Select up to 20 eligible requests.'))
  }
  const enter = (next: InvestigationAction) => { cancelBatch.deselectAll(); retryBatch.deselectAll(); setAction(next); setSelecting(true); setSearch(''); setPage(0); setNotice('') }
  const inline = (next: InvestigationAction, snapshot: InvestigationActionSnapshot) => {
    const target = next === 'cancel' ? cancelBatch : retryBatch
    if (disabled || !target.deselectAll() || !target.select([snapshot], true)) return
    setAction(next); setReview([snapshot]); setNotice('')
  }
  const confirm = async () => {
    if (disabled || !review || !guard()) return
    setChecking(true); setNotice('')
    try {
      const fresh = await refresh()
      if (!guard()) return
      if (!fresh || fresh.admissionId !== admission.id || review.length !== current.current.selected.length || review.some(snapshot => !canReviewInvestigationAction(snapshot, fresh, action)
        || !current.current.selected.some(row => sameInvestigationActionSnapshot(row.snapshot, snapshot))) || !batch.prepare(fresh)) {
        setNotice(t('申请内容、状态或所选清单已变化；请返回逐项重新核对，本次未发送。', 'Requests or selection changed. Review each item again; nothing was sent.')); return
      }
      setReview(null); void batch.start(guard)
    } catch { setNotice(t('最新申请读取失败，请重试；原选择已保留。', 'Could not reload requests; selections retained.')) }
    finally { setChecking(false) }
  }
  const stateLabel = (snapshot: InvestigationActionSnapshot) => ({ issued: t('待执行', 'Pending'), accepted: t('检查中', 'In progress'), 'in-progress': t('检查中', 'In progress'), 'generation-failed': t('未出结果', 'No result'), cancelled: t('已取消', 'Cancelled'), reported: t('待阅', 'Unread'), acknowledged: t('已阅', 'Read') })[snapshot.request.status]
  const details = (snapshot: InvestigationActionSnapshot) => <div className="flex flex-col gap-1 text-xs text-muted-foreground"><span>{snapshot.kind === 'laboratory' ? indicationLabel(snapshot.request.indicationCode, getWorkspaceMessages(locale)) : snapshot.request.indication}</span>{snapshot.request.surgeryExecutionId ? <span>{t('术后复查 · ', 'Postoperative recheck · ')}{surgeries?.find(surgery => surgery.id === snapshot.request.surgeryExecutionId)?.actualProcedure.coding.display ?? t('已关联手术', 'Linked procedure')}</span> : null}</div>
  return <section aria-label={t('检查申请', 'Investigation requests')} className="flex min-w-0 flex-col gap-2">
    {!selecting && !unknown && guard() && (eligible('cancel').length >= 2 || eligible('retry').length >= 2) ? <DropdownMenu><DropdownMenuTrigger render={<Button variant="ghost" size="sm" disabled={disabled} />}>{t('更多', 'More')}</DropdownMenuTrigger><DropdownMenuContent>
      {eligible('cancel').length >= 2 ? <DropdownMenuItem onClick={() => enter('cancel')}>{t('多选取消申请', 'Select cancellations')}</DropdownMenuItem> : null}
      {eligible('retry').length >= 2 ? <DropdownMenuItem onClick={() => enter('retry')}>{t('多选失败重试', 'Select retries')}</DropdownMenuItem> : null}
    </DropdownMenuContent></DropdownMenu> : null}
    {selecting ? <div className="flex flex-wrap items-center gap-2"><Input aria-label={t('搜索待处理检查申请', 'Search investigation requests')} value={search} onChange={event => { setSearch(event.currentTarget.value); setPage(0) }} />
      <Button variant="outline" disabled={disabled} onClick={() => select(visible.filter(entry => !investigationActionUnavailable(entry, action)), true)}>{t(`全选本页可${label}`, `Select eligible ${label}`)}</Button>
      <Button variant="ghost" disabled={unknown || batch.busy} onClick={() => { batch.deselectAll(); setSelecting(false) }}>{t('退出多选', 'Exit selection')}</Button>
      {pages > 1 ? <><Button variant="ghost" disabled={!shownPage} onClick={() => setPage(shownPage - 1)}>{t('上一页', 'Previous')}</Button><span>{shownPage + 1}/{pages}</span><Button variant="ghost" disabled={shownPage + 1 >= pages} onClick={() => setPage(shownPage + 1)}>{t('下一页', 'Next')}</Button></> : null}
    </div> : null}
    {visible.map(snapshot => <InpatientItemRow key={snapshot.request.id} title={investigationActionName(snapshot)} badge={<Badge variant={snapshot.request.status === 'generation-failed' ? 'warning' : 'outline'}>{stateLabel(snapshot)}</Badge>} metadata={details(snapshot)} actions={<>
      {selecting ? <Checkbox aria-label={t(`选择${label}：${investigationActionName(snapshot)}`, `Select ${label}: ${investigationActionName(snapshot)}`)} checked={selected.some(row => row.snapshot.request.id === snapshot.request.id)} disabled={disabled || investigationActionUnavailable(snapshot, action)} onCheckedChange={checked => select([snapshot], checked)} /> : <>
        {!investigationActionUnavailable(snapshot, 'cancel') ? <Button size="sm" variant="outline" data-agent-confirm disabled={disabled} onClick={() => inline('cancel', snapshot)}>{t('取消申请', 'Cancel request')}</Button> : null}
        {!investigationActionUnavailable(snapshot, 'retry') ? <Button size="sm" variant="outline" data-agent-confirm disabled={disabled} onClick={() => inline('retry', snapshot)}>{t('重试', 'Retry')}</Button> : null}
      </>}
    </>} />)}
    {selecting && selected.length > 0 ? <div role="region" aria-label={cancel ? t('集中取消申请操作', 'Request cancellation actions') : t('集中重新生成操作', 'Generation retry actions')} className="flex flex-wrap items-center gap-2 border-t py-2 text-sm">
      <span>{t(`已选 ${selected.length} 项`, `${selected.length} selected`)}</span><Button size="sm" variant="ghost" disabled={disabled} onClick={() => batch.deselectAll()}>{t('清空选择', 'Clear selection')}</Button>
      <Button size="sm" data-agent-confirm disabled={disabled} onClick={() => { setReview(selected.map(row => row.snapshot)); setNotice('') }}>{t(`集中${label}`, `Review ${label}`)}</Button>
    </div> : null}
    {cancelBatch.failed || retryBatch.failed ? <Alert variant="destructive"><AlertDescription>{t('原选择无法可靠读取或保存，已阻止发送。', 'Original selections cannot be read or saved reliably.')}
      {cancelBatch.failed ? <Button data-agent-responsibility="" variant="outline" onClick={() => { setAction('cancel'); setDiscard(true) }}>{t('丢弃取消申请待办', 'Discard cancellation selections')}</Button> : null}
      {retryBatch.failed ? <Button data-agent-responsibility="" variant="outline" onClick={() => { setAction('retry'); setDiscard(true) }}>{t('丢弃失败重试待办', 'Discard retry selections')}</Button> : null}
    </AlertDescription></Alert> : null}
    {[{ batch: cancelBatch, action: 'cancel' as const }, { batch: retryBatch, action: 'retry' as const }].map(({ batch, action }) => <div key={action}>
      {batch.items.length > 0 ? <section aria-label={t(`${action === 'cancel' ? '取消申请' : '重新生成'}逐项结果`, 'Action outcomes')} className="text-sm">
        {batch.items.some(item => item.status === 'success') ? <h4 className="font-medium">{t(`成功 ${batch.items.filter(item => item.status === 'success').length}/${batch.items.length}`, `${batch.items.filter(item => item.status === 'success').length}/${batch.items.length} succeeded`)}</h4> : null}
        {!batch.busy && batch.items.every(item => item.status === 'success') ? <p role="status">{action === 'cancel' ? t('已完成取消申请', 'Cancellation completed') : t('已提交重新生成', 'Retries submitted')}</p> : null}
        {batch.items.map(item => <p key={item.row.revision}>{investigationActionName(item.row.snapshot)}：{item.status === 'success' ? action === 'cancel' ? t('申请已取消', 'Request cancelled') : t('已提交重新生成，等待报告', 'Retry submitted; awaiting report') : item.status === 'unknown' ? t('结果待确认', 'Result unconfirmed') : item.status === 'failed' ? getWorkspaceErrorMessage(new ApiClientError(0, item.error?.code ?? '', ''), getWorkspaceMessages(locale)) : t('尚未发送', 'Not sent')}</p>)}
        {batch.items.some(item => item.status === 'unknown') ? <Button data-agent-confirm disabled={batch.busy || loading || !guard()} onClick={() => { void batch.recover(guard) }}>{t(`恢复原${action === 'cancel' ? '取消申请' : '重新生成'}`, 'Recover original action')}</Button> : null}
      </section> : null}
    </div>)}
    {notice && !review ? <Alert><AlertDescription>{notice}</AlertDescription></Alert> : null}
    <Dialog pending={checking} open={review !== null} onOpenChange={open => { if (!open) setReview(null) }}><DialogContent className="sm:max-w-[720px]"><DialogHeader><DialogTitle>{cancel ? t('集中取消检查申请', 'Review request cancellations') : t('集中重试结果生成', 'Review generation retries')}</DialogTitle><DialogDescription>{admission.patientName}</DialogDescription></DialogHeader>
      <div className="flex flex-col gap-2 overflow-y-auto p-4">{notice ? <Alert variant="destructive"><AlertDescription>{notice}</AlertDescription></Alert> : null}{review?.map(snapshot => <article key={snapshot.request.id}><strong>{investigationActionName(snapshot)}</strong>{details(snapshot)}</article>)}<p className="text-sm">{cancel ? t('取消理由：不再需要。既有费用和记录保留，不自动退款。', 'No longer needed. Existing charges and records remain; no automatic refund.') : t('重新提交生成，等待报告签发。', 'Retry generation; wait for report issuance.')}</p></div>
      <DialogFooter><DialogClose render={<Button variant="outline" />}>{t('返回修改', 'Back')}</DialogClose><Button data-agent-confirm disabled={disabled} onClick={() => { void confirm() }}>{cancel ? t('确认取消申请', 'Confirm cancellation') : t('确认重新生成', 'Confirm retries')}</Button></DialogFooter>
    </DialogContent></Dialog>
    <Dialog open={discard} onOpenChange={setDiscard}><DialogContent><DialogHeader><DialogTitle>{t('丢弃待处理清单', 'Discard list')}</DialogTitle><DialogDescription>{t('清除未发送的选择，保留已完成操作。', 'Clear unsent selections; completed operations remain.')}</DialogDescription></DialogHeader><DialogFooter><DialogClose render={<Button variant="outline" />}>{t('保留待处理清单', 'Keep list')}</DialogClose><Button data-agent-responsibility="" disabled={batch.busy || unknown} onClick={() => { if (batch.clear()) setDiscard(false) }}>{t('确认丢弃', 'Confirm discard')}</Button></DialogFooter></DialogContent></Dialog>
  </section>
}
