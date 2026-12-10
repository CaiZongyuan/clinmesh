import { getHisOperation, commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Fragment, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { ApiClientError, apiGet, apiMutation, getDoctorCase, getSession, newIdempotencyKey } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { goldenCaseUnprepopulatedErrorMessage, laboratoryGenerationErrorMessage } from './laboratory-generation-error.ts'
import { ActionDraftStorageError, actionCommand, actionKey, actionScope, discardActionDraft, investigationActionChanged, loadActionDraft, requestSnapshot, saveActionDraft, unavailableAction,
  type ActionDraft, type ActionRow, type ActionScope, type InvestigationAction, type InvestigationKind, type InvestigationRequest,
  type OutpatientInvestigationActionContext } from './outpatient-investigation-action-store.ts'

const activeScopes = new Set<string>()
const requestStatusLabels: Record<InvestigationRequest['status'], [string, string]> = {
  issued: ['已开具', 'Issued'], accepted: ['已受理', 'Accepted'], 'in-progress': ['检查中', 'In progress'],
  reported: ['已报告', 'Reported'], acknowledged: ['医生已阅', 'Acknowledged'],
  'generation-failed': ['未取得结果', 'No result'], cancelled: ['已取消', 'Cancelled'],
}
const actionLabels = {
  cancel: {
    label: ['取消', 'Cancel'], row: ['取消申请', 'Cancel request'], discard: ['丢弃取消清单', 'Discard cancellation list'],
    results: ['取消申请结果', 'Cancellation results'], unknown: ['原取消结果待查明', 'Original cancellation result unknown'], recover: ['恢复原取消', 'Recover original cancellation'],
    preview: ['取消申请核对', 'Review request cancellation'], confirm: ['确认取消申请', 'Confirm cancellation'],
  },
  retry: {
    label: ['重试', 'Retry'], row: ['重试', 'Retry'], discard: ['丢弃重试清单', 'Discard retry list'],
    results: ['重试申请结果', 'Retry results'], unknown: ['原重试结果待查明', 'Original retry result unknown'], recover: ['恢复原重试', 'Recover original retry'],
    preview: ['重试申请核对', 'Review request retry'], confirm: ['确认重试申请', 'Confirm retry'],
  },
} satisfies Record<InvestigationAction, Record<string, [string, string]>>
// Persisted outcomes use these bounded canonical messages. Translate at display time so changing locale also translates restored lists.
const englishActionMessages: Readonly<Record<string, string>> = {
  '当前状态或关联费用不允许办理，请核对后重试': 'The current state or associated charges prevent this action. Review before retrying.',
  '当前岗位无权办理': 'Your current role cannot perform this action.',
  '申请已变化，请重新核对': 'The request has changed. Review it again.',
  '本项未完成，请重新核对': 'This item did not complete. Review it again.',
  '无法保存待处理清单，请恢复存储后重试': 'The pending list could not be saved. Restore storage before retrying.',
  '办理成功': 'Completed successfully',
  '原结果仍待查明，请再次恢复原操作': 'The original result is still unknown. Recover the original action again.',
  '当前就诊只读，未查到原回执；请保留原操作。': 'This encounter is read-only and the original receipt was not found. Keep the original attempt.',
  '当前就诊只读，本项尚未发送。': 'This encounter is read-only. This item was not sent.',
  '原操作已查明，余项请重新核对后办理': 'The original action is resolved. Review the remaining items before continuing.',
  '待处理清单已变化，请重新核对': 'The pending list has changed. Review it again.',
  '尚未办理': 'Not yet processed',
  '患者或就诊状态已变化，请重新核对': 'The patient or encounter has changed. Review it again.',
  '申请已不存在': 'The request no longer exists.',
  '申请状态、费用或内容已变化，请重新核对': 'The request status, charges or content have changed. Review it again.',
  '结果待查明，后续项目已停止': 'The result is unknown. Subsequent items have stopped.',
  '请先恢复原操作，再重新核对余项': 'Recover the original action first, then review the remaining items.',
  '无法读取或保存待处理清单，请恢复存储后重试': 'The pending list could not be read or saved. Restore storage before retrying.',
  '操作未完成；原结果待查明时请先恢复，余项需重新核对': 'The action did not complete. Recover any unknown original result, then review the remaining items.',
  '仅未取得结果的申请可重试': 'Only requests without a result can be retried.',
  '当前项目不支持重试，请调整申请': 'This item does not support retry. Revise the request.',
  '仅未受理的申请可取消': 'Only requests that have not been accepted can be cancelled.',
  '费用结果待查明，请先恢复原资金操作': 'The financial result is unknown. Recover the original financial action first.',
  '请先撤销关联检查的有效医保待遇': 'Cancel the associated active insurance benefits first.',
}
function actionMessage(message: string | undefined, locale: WorkspaceLocale) {
  if (message === undefined) return ''
  return locale === 'zh-CN' ? message : Object.hasOwn(englishActionMessages, message) ? englishActionMessages[message] : 'Review this item before continuing.'
}
class ActionReadOnly extends Error {}
const proofSchema = z.object({ auditId: z.string().min(1), effects: z.array(z.object({ kind: z.string(), reference: z.string(), versionId: z.string() }).loose()),
  data: z.object({ request: z.object({ id: z.string(), version: z.number(), status: z.string(),
    serviceRequestId: z.string(), serviceRequestVersion: z.string(), taskId: z.string(), taskVersion: z.string() }).loose() }).loose() }).loose()
function read(scope: ActionScope) {
  try { return { draft: loadActionDraft(scope), error: false } }
  catch { return { draft: null, error: true } }
}
function sameSnapshot(row: ActionRow, request: InvestigationRequest | undefined) {
  return request !== undefined && JSON.stringify(row.snapshot) === JSON.stringify(requestSnapshot(request, row.snapshot.title))
}
function rejected(error: unknown) {
  return error instanceof ApiClientError && error.status >= 400 && error.status < 500
    && !['UNEXPECTED_RESPONSE', 'IDEMPOTENCY_KEY_REUSED'].includes(error.code)
}
function errorMessage(error: unknown) {
  if (error instanceof ApiClientError && error.code === 'WORKFLOW_CONFLICT') return '当前状态或关联费用不允许办理，请核对后重试'
  if (error instanceof ApiClientError && error.status === 403) return '当前岗位无权办理'
  if (error instanceof ApiClientError && error.status === 409) return '申请已变化，请重新核对'
  return '本项未完成，请重新核对'
}
function useActionList(context: OutpatientInvestigationActionContext, kind: InvestigationKind, action: InvestigationAction, readOnly: boolean) {
  const scope = actionScope(context, kind, action), key = actionKey(scope)
  const [state, setState] = useState(() => ({ key, ...read(scope) }))
  const [message, setMessage] = useState({ key, text: '' })
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const current = useRef(key)
  current.current = key
  const mounted = useRef(true)
  const currentReadOnly = useRef(readOnly)
  currentReadOnly.current = readOnly
  const failedStorage = useRef<string | null>(null)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    const refresh = () => { const latest = read(scope); setState({ key, ...latest, error: latest.error || failedStorage.current === key }) }
    refresh()
    window.addEventListener(investigationActionChanged, refresh)
    return () => window.removeEventListener(investigationActionChanged, refresh)
  // The serialized key includes the complete scope.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const loaded = state.key === key ? state : read(scope)
  const draft = loaded.draft
  const notify = (value: string) => { if (mounted.current && current.current === key) setMessage({ key, text: value }) }
  const change = (update: (value: ActionDraft) => ActionDraft) => {
    try {
      const value = loadActionDraft(scope)
      if (activeScopes.has(key) || value.intent !== null) return false
      saveActionDraft(update(value))
      notify('')
      return true
    } catch {
      failedStorage.current = key
      setState({ key, ...read(scope), error: true }); notify('无法保存待处理清单，请恢复存储后重试')
      return false
    }
  }
  const result = (value: ActionDraft, row: ActionRow, status: ActionDraft['results'][number]['status'], text: string) => ({
    ...value, results: value.results.map(item => item.revision === row.revision ? { ...item, status, message: text } : item),
  })
  const settle = (intent: NonNullable<ActionDraft['intent']>) => {
    const value = loadActionDraft(scope)
    if (value.intent?.key !== intent.key) throw new Error('Original attempt changed')
    // Settle the original revision before removing its recovery record. A failed cleanup can only repeat this settlement.
    const settled = result({ ...value, rows: value.rows.filter(row => row.revision !== intent.row.revision), intent: { ...intent, settled: true } }, intent.row, 'success', '办理成功')
    saveActionDraft(settled)
    saveActionDraft({ ...settled, intent: null })
  }
  const assertSession = async () => {
    const session = await getSession()
    if (session.user.id !== scope.accountId || JSON.stringify(session.actor) !== JSON.stringify(scope.actor)
      || current.current !== key || !mounted.current) throw new Error('办理上下文已切换，请回到原患者与岗位核对')
  }
  const send = async (intent: NonNullable<ActionDraft['intent']>) => {
    if (currentReadOnly.current) throw new ActionReadOnly()
    const operation = getHisOperation(intent.command.operation)
    const response = await apiMutation(operation.http.path.replace(':requestId', encodeURIComponent(intent.command.input.requestId)),
      operation.output, intent.command.body, { idempotencyKey: intent.key })
    verify(intent, response)
  }
  const verify = (intent: NonNullable<ActionDraft['intent']>, response: unknown) => {
    const parsed = proofSchema.parse(getHisOperation(intent.command.operation).output.parse(response))
    const original = intent.row.snapshot, request = parsed.data.request
    const taskVersion = String(BigInt(original.taskVersion) + 1n)
    const serviceRequestVersion = action === 'cancel' ? String(BigInt(original.serviceRequestVersion) + 1n) : original.serviceRequestVersion
    const effect = (reference: string, version: string) => parsed.effects.some(item => item.kind === 'updated' && item.reference === reference && item.versionId === version)
    if (request.id !== original.id || request.version !== original.version + 1 || request.status !== (action === 'cancel' ? 'cancelled' : 'in-progress')
      || request.taskId !== original.taskId || request.taskVersion !== taskVersion
      || request.serviceRequestId !== original.serviceRequestId || request.serviceRequestVersion !== serviceRequestVersion
      || !effect(`Task/${original.taskId}`, taskVersion)
      || (action === 'cancel' && !effect(`ServiceRequest/${original.serviceRequestId}`, serviceRequestVersion))) throw new Error('未取得匹配的原操作回执')
  }
  const run = async (plan: ActionRow[] | null) => {
    if (activeScopes.has(key) || plan !== null && currentReadOnly.current) return
    activeScopes.add(key); setBusyKey(key)
    try {
      let value = loadActionDraft(scope)
      await assertSession()
      if (plan === null) {
        const intent = value.intent
        if (intent === null) return
        if (intent.settled) { settle(intent); await context.onChanged(); return }
        // Receipt failures never become a definite command rejection. Only a missing receipt permits the original resend.
        let receipt
        try {
          receipt = await apiGet(`/api/his/v1/command-receipts?${new URLSearchParams({ operationId: intent.command.operation, idempotencyKey: intent.key })}`, commandReceiptLookupSchema)
        } catch (error) {
          if (!(error instanceof ApiClientError && error.code === 'COMMAND_RECEIPT_NOT_FOUND' && error.status === 404)) {
            notify('原结果仍待查明，请再次恢复原操作'); return
          }
        }
        if (receipt !== undefined) {
          if (receipt.operationId !== intent.command.operation || receipt.idempotencyKey !== intent.key || receipt.status !== 'completed') {
            notify('原结果仍待查明，请再次恢复原操作'); return
          }
          verify(intent, receipt.response)
        } else {
          if (currentReadOnly.current) { notify('当前就诊只读，未查到原回执；请保留原操作。'); return }
          await assertSession()
          try { await send(intent) }
          catch (error) {
            if (rejected(error)) {
              saveActionDraft(result({ ...loadActionDraft(scope), intent: null }, intent.row, 'rejected', errorMessage(error)))
              await context.onChanged(); return
            }
            throw error
          }
        }
        settle(intent)
        await context.onChanged()
        notify('原操作已查明，余项请重新核对后办理')
        return
      }
      if (value.intent !== null || plan.length === 0) return
      // Review owns a fixed set. Another mounted view cannot enlarge this submission.
      if (plan.some(row => !value.rows.some(item => item.revision === row.revision && item.selected && JSON.stringify(item.snapshot) === JSON.stringify(row.snapshot)))) {
        notify('待处理清单已变化，请重新核对'); return
      }
      value = { ...value, results: plan.map(row => ({ revision: row.revision, title: row.snapshot.title, status: 'waiting', message: '尚未办理' })) }
      saveActionDraft(value)
      for (const row of plan) {
        await assertSession()
        const detail = await getDoctorCase(scope.caseId)
        if (detail.patient.id !== scope.patientId || detail.encounter.id !== scope.encounterId || detail.encounter.status !== 'in-progress') {
          notify('患者或就诊状态已变化，请重新核对'); break
        }
        const requests = kind === 'laboratory' ? detail.laboratoryRequests?.requests : kind === 'imaging' ? detail.imagingRequests?.requests : kind === 'examination' ? detail.examinationRequests?.requests : detail.pathologyRequests?.requests
        const request = requests?.find(item => item.id === row.snapshot.id)
        const issue = request === undefined ? '申请已不存在' : unavailableAction(request, action)
        if (!sameSnapshot(row, request) || issue !== undefined) {
          saveActionDraft(result(loadActionDraft(scope), row, 'rejected', issue ?? '申请状态、费用或内容已变化，请重新核对'))
          continue
        }
        const intent = { row, command: actionCommand(scope, row), key: newIdempotencyKey(), settled: false }
        saveActionDraft({ ...loadActionDraft(scope), intent })
        try {
          await assertSession()
          await send(intent)
        } catch (error) {
          if (error instanceof ActionReadOnly) {
            saveActionDraft(result({ ...loadActionDraft(scope), intent: null }, row, 'rejected', '当前就诊只读，本项尚未发送。'))
            await context.onChanged()
            break
          }
          if (rejected(error)) {
            saveActionDraft(result({ ...loadActionDraft(scope), intent: null }, row, 'rejected', errorMessage(error)))
            await context.onChanged()
            continue
          }
          saveActionDraft(result(loadActionDraft(scope), row, 'unknown', '结果待查明，后续项目已停止'))
          notify('请先恢复原操作，再重新核对余项')
          break
        }
        settle(intent)
        await context.onChanged()
      }
    } catch (error) {
      const latest = read(scope)
      if (latest.error || error instanceof ActionDraftStorageError) { failedStorage.current = key; setState({ key, ...latest, error: true }) }
      notify(latest.error || error instanceof ActionDraftStorageError ? '无法读取或保存待处理清单，请恢复存储后重试' : '操作未完成；原结果待查明时请先恢复，余项需重新核对')
    } finally {
      activeScopes.delete(key)
      if (mounted.current && current.current === key) setBusyKey(null)
      window.dispatchEvent(new CustomEvent(investigationActionChanged))
    }
  }
  const discard = () => {
    if (!mounted.current || current.current !== key || activeScopes.has(key)) return false
    try {
      if (!discardActionDraft(scope)) { notify('请先恢复原操作，再重新核对余项'); return false }
      failedStorage.current = null
      setState({ key, ...read(scope) }); notify('')
      return true
    } catch {
      failedStorage.current = key
      setState({ key, ...read(scope), error: true }); notify('无法读取或保存待处理清单，请恢复存储后重试')
      return false
    }
  }
  return { draft, error: loaded.error, message: message.key === key ? message.text : '', busy: busyKey === key || activeScopes.has(key), change, run, discard,
    reload: () => { const latest = read(scope); if (!latest.error) failedStorage.current = null; setState({ key, ...latest }) } }
}

export interface InvestigationActionRecord { request: InvestigationRequest; title: string }
/** 未完成申请行的状态词：未出结果、待缴费或检查中。 */
function inFlightStatus(request: InvestigationRequest): { label: [string, string]; variant: 'destructive' | 'warning' | 'info' } {
  if (request.status === 'generation-failed') return { label: ['未出结果', 'No result'], variant: 'destructive' }
  return request.billing?.status === 'pending' || request.billing?.status === 'partial'
    ? { label: ['待缴费', 'Awaiting payment'], variant: 'warning' } : { label: ['检查中', 'In progress'], variant: 'info' }
}
/** 同一类检查的未完成申请行；取消与重试只在该行当前允许时出现，逐项核对后经可恢复流程办理。 */
export function OutpatientInvestigationActions({ category, context, kind, locale, records, readOnly }: {
  category: string
  context: OutpatientInvestigationActionContext
  kind: InvestigationKind
  locale: WorkspaceLocale
  records: InvestigationActionRecord[]
  readOnly: boolean
}) {
  const zh = locale === 'zh-CN'
  const text = (value: readonly [string, string]) => value[zh ? 0 : 1]
  const cancel = useActionList(context, kind, 'cancel', readOnly), retry = useActionList(context, kind, 'retry', readOnly)
  const [preview, setPreview] = useState<{ action: InvestigationAction; row: ActionRow } | null>(null)
  const [discard, setDiscard] = useState<InvestigationAction | null>(null)
  const lists = { cancel, retry }, pending = cancel.busy || retry.busy || cancel.draft?.intent != null || retry.draft?.intent != null
  const blocked = pending || cancel.error || retry.error || readOnly
  const scopeKey = JSON.stringify(actionScope(context, kind, 'cancel'))
  useEffect(() => { setPreview(null); setDiscard(null) }, [scopeKey])
  const issue = (row: ActionRow, action: InvestigationAction) => {
    const current = records.find(item => item.request.id === row.snapshot.id)?.request
    if (current === undefined) return '申请已不存在'
    return sameSnapshot(row, current) ? unavailableAction(current, action) : '申请状态、费用或内容已变化，请重新核对'
  }
  const previewIssue = preview === null ? undefined : issue(preview.row, preview.action)
  const reason = (request: InvestigationRequest) => request.generationError === undefined ? undefined : kind === 'laboratory'
    ? laboratoryGenerationErrorMessage(request.generationError.code, locale, request.generationError.message)
    : goldenCaseUnprepopulatedErrorMessage(request.generationError.code, locale, request.generationError.message) ?? request.generationError.message
  return <>
    {cancel.error || retry.error ? <Alert variant="destructive"><AlertTitle>{text(['待处理清单存储不可用', 'Pending-list storage unavailable'])}</AlertTitle><AlertDescription>{category}{text(['：无法核对原操作，已停止写入。', ': The original action cannot be verified. Writes have stopped.'])}
      <div className="flex flex-wrap gap-2"><Button onClick={() => { cancel.reload(); retry.reload() }} size="sm" variant="outline">{text(['重新读取清单', 'Reload pending list'])}</Button>
        {(['cancel', 'retry'] as const).filter(action => lists[action].error).map(action => <Button disabled={pending} key={action} onClick={() => setDiscard(action)} size="sm" variant="outline">{text(actionLabels[action].discard)}</Button>)}</div></AlertDescription></Alert> : null}
    {(['cancel', 'retry'] as const).map(action => {
      const list = lists[action], copy = actionLabels[action], results = list.draft?.results ?? []
      return <Fragment key={action}>
        {list.message ? <p role="status" className="text-sm">{actionMessage(list.message, locale)}</p> : null}
        {list.draft?.intent == null ? null : <Alert><AlertTitle>{text(copy.unknown)}：{list.draft.intent.row.snapshot.title}</AlertTitle><AlertDescription><Button disabled={list.busy || list.error} onClick={() => void list.run(null)} size="sm">{text(copy.recover)}</Button></AlertDescription></Alert>}
        {results.length === 0 ? null : <section aria-label={text(copy.results)} className="text-sm" role="region">
          {results.map(item => <p className={item.status === 'success' ? undefined : 'text-destructive'} key={item.revision}>{text(copy.label)} {item.title}{text(['：', ': '])}{actionMessage(item.message, locale)}</p>)}
        </section>}
      </Fragment>
    })}
    {records.map(({ request, title }) => {
      const status = inFlightStatus(request), why = reason(request)
      const allowed = (['cancel', 'retry'] as const).filter(action => !readOnly && unavailableAction(request, action) === undefined)
      return <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2" key={request.id}>
        <Badge variant={status.variant}>{text(status.label)}</Badge>
        <span className="min-w-0 font-medium break-words">{title}</span>
        <span className="text-xs text-muted-foreground">{category}</span>
        {why === undefined ? null : <span className="min-w-0 text-xs text-muted-foreground break-words">{why}</span>}
        {allowed.length === 0 ? null : <span className="ml-auto flex gap-2">{allowed.map(action => <Button aria-label={`${text(actionLabels[action].row)}${text(['：', ': '])}${title}`} disabled={blocked} key={action} size="sm" variant="outline"
          onClick={() => setPreview({ action, row: { revision: newIdempotencyKey(), snapshot: requestSnapshot(request, title), selected: true } })}>{text(actionLabels[action].row)}</Button>)}</span>}
      </div>
    })}
    <Dialog open={preview !== null} onOpenChange={open => { if (!open) setPreview(null) }}>
      <DialogContent><DialogHeader><DialogTitle>{text(actionLabels[preview?.action ?? 'cancel'].preview)}</DialogTitle><DialogDescription>{context.patientName}{text([' · 同患者同次就诊。', ' · This patient and encounter. '])}{preview?.action === 'cancel' ? text(['取消不等于退款；退款须按原交易另行办理。未知资金须先查明，有效医保待遇须先撤销。', 'Cancellation does not issue a refund; refunds must be handled separately against the original transaction. Resolve unknown funds and cancel active insurance benefits first.']) : text(['仅重试未取得结果且仍支持重试的申请。', 'Only eligible requests without a result will be retried.'])}</DialogDescription></DialogHeader>
        {preview === null ? null : <article><strong>{preview.row.snapshot.title}</strong><p>{text(requestStatusLabels[preview.row.snapshot.status])} · {preview.action === 'cancel' ? text(['取消原因：不再需要', 'Reason: no longer needed']) : text(['重试取得结果', 'Retry to obtain a result'])}</p>{previewIssue ? <p className="text-destructive">{actionMessage(previewIssue, locale)}</p> : null}</article>}
        <Button disabled={blocked || preview === null || previewIssue !== undefined} onClick={() => {
          if (preview === null) return
          const { action, row } = preview
          setPreview(null)
          // 草稿只保留本次核对的一项，原取消／重试结果待查明时 change 不会写入，run 随之拒绝。
          if (lists[action].change(value => ({ ...value, rows: [row] }))) void lists[action].run([row])
        }}>{text(actionLabels[preview?.action ?? 'cancel'].confirm)}</Button>
      </DialogContent>
    </Dialog>
    <Dialog open={discard !== null} onOpenChange={open => { if (!open) setDiscard(null) }}><DialogContent><DialogHeader><DialogTitle>{text(['确认丢弃待处理清单', 'Confirm discarding the pending list'])}</DialogTitle><DialogDescription>{text(['将移除本动作的待处理项目；不会取消已开具申请，也不会删除正式记录。', 'This removes pending items for this action. It does not cancel issued requests or delete clinical records.'])}</DialogDescription></DialogHeader><Button disabled={pending} onClick={() => { if (discard && lists[discard].discard()) setDiscard(null) }}>{text(['确认丢弃', 'Confirm discard'])}</Button></DialogContent></Dialog>
  </>
}
