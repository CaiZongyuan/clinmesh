import { getHisOperation, commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import { RotateCcwIcon, XIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { ApiClientError, apiGet, apiMutation, getDoctorCase, getSession, newIdempotencyKey } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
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
    label: ['取消', 'Cancel'], main: ['集中取消申请', 'Cancel selected requests'],
    select: ['选择取消：', 'Select cancellation: '], selectPage: ['全选本页可取消申请', 'Select eligible cancellations on this page'],
    clear: ['清空取消选择', 'Clear cancellation selection'], discard: ['丢弃取消清单', 'Discard cancellation list'],
    pending: ['取消申请完整待处理清单', 'Pending cancellations'], pendingItem: ['待处理取消：', 'Pending cancellation: '],
    remove: ['移除取消：', 'Remove cancellation: '], results: ['取消申请逐项结果', 'Cancellation results'],
    unknown: ['原取消结果待查明', 'Original cancellation result unknown'], recover: ['恢复原取消', 'Recover original cancellation'],
    preview: ['集中取消申请核对', 'Review request cancellations'], confirm: ['确认取消申请', 'Confirm cancellations'],
  },
  retry: {
    label: ['重试', 'Retry'], main: ['集中重试申请', 'Retry selected requests'],
    select: ['选择重试：', 'Select retry: '], selectPage: ['全选本页可重试申请', 'Select eligible retries on this page'],
    clear: ['清空重试选择', 'Clear retry selection'], discard: ['丢弃重试清单', 'Discard retry list'],
    pending: ['重试申请完整待处理清单', 'Pending retries'], pendingItem: ['待处理重试：', 'Pending retry: '],
    remove: ['移除重试：', 'Remove retry: '], results: ['重试申请逐项结果', 'Retry results'],
    unknown: ['原重试结果待查明', 'Original retry result unknown'], recover: ['恢复原重试', 'Recover original retry'],
    preview: ['集中重试申请核对', 'Review request retries'], confirm: ['确认重试申请', 'Confirm retries'],
  },
} satisfies Record<InvestigationAction, Record<string, [string, string]>>
// Persisted outcomes use these bounded canonical messages. Translate at display time so changing locale also translates restored lists.
const englishActionMessages: Readonly<Record<string, string>> = {
  '当前状态或关联费用不允许办理，请核对后重试': 'The current state or associated charges prevent this action. Review before retrying.',
  '当前岗位无权办理': 'Your current role cannot perform this action.',
  '申请已变化，请重新核对': 'The request has changed. Review it again.',
  '本项未完成，请重新核对': 'This item did not complete. Review it again.',
  '最多保留20项，请先移除不需要的项目': 'Keep at most 20 items. Remove unwanted items first.',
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
class ActionSelectionLimit extends Error {}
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
      if (activeScopes.has(key) || value.intent !== null) return
      saveActionDraft(update(value))
      notify('')
    } catch (error) {
      if (error instanceof ActionSelectionLimit) { notify('最多保留20项，请先移除不需要的项目'); return }
      failedStorage.current = key
      setState({ key, ...read(scope), error: true }); notify('无法保存待处理清单，请恢复存储后重试')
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
  const run = async (plan: ActionRow[] | null, options?: { standalone?: boolean }) => {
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
      if (options?.standalone === true) {
        const mergedRows = [
          ...value.rows.filter(item => !plan.some(row => row.snapshot.id === item.snapshot.id)),
          ...plan,
        ]
        if (mergedRows.length > 20) {
          notify('最多保留20项，请先移除不需要的项目'); return
        }
        value = { ...value, rows: mergedRows }
      } else {
        // Review owns a fixed set. Another mounted view cannot enlarge this submission.
        if (plan.some(row => !value.rows.some(item => item.revision === row.revision && item.selected && JSON.stringify(item.snapshot) === JSON.stringify(row.snapshot)))) {
          notify('待处理清单已变化，请重新核对'); return
        }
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
  const dismissResults = () => {
    change(value => ({ ...value, results: [] }))
    notify('')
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
  return { draft, error: loaded.error, message: message.key === key ? message.text : '', busy: busyKey === key || activeScopes.has(key), change, dismissResults, run, discard,
    reload: () => { const latest = read(scope); if (!latest.error) failedStorage.current = null; setState({ key, ...latest }) } }
}

export interface InvestigationActionRecord { request: InvestigationRequest; title: string; statusLabel: string }
export function OutpatientInvestigationActions({ context, kind, locale, records, onSelectRequest, selectedRequestId, readOnly }: {
  context: OutpatientInvestigationActionContext
  kind: InvestigationKind
  locale: WorkspaceLocale
  records: InvestigationActionRecord[]
  onSelectRequest: (id: string) => void
  selectedRequestId?: string | undefined
  readOnly: boolean
}) {
  const zh = locale === 'zh-CN'
  const text = (value: readonly [string, string]) => value[zh ? 0 : 1]
  const cancel = useActionList(context, kind, 'cancel', readOnly), retry = useActionList(context, kind, 'retry', readOnly)
  const [query, setQuery] = useState(''), [page, setPage] = useState(0)
  const [filter, setFilter] = useState<'all' | 'unread' | 'progress'>('all')
  const [batchAction, setBatchAction] = useState<InvestigationAction | null>(null)
  const [preview, setPreview] = useState<{ action: InvestigationAction; rows: ActionRow[]; standalone?: boolean } | null>(null)
  const [discard, setDiscard] = useState<InvestigationAction | null>(null)
  const lists = { cancel, retry }, pending = cancel.busy || retry.busy || cancel.draft?.intent != null || retry.draft?.intent != null
  const blocked = pending || cancel.error || retry.error || readOnly
  const filtered = records.filter(item => item.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    && (filter === 'all' || (filter === 'unread' ? item.request.status === 'reported' : ['issued', 'accepted', 'in-progress'].includes(item.request.status))))
  const totalPages = Math.max(1, Math.ceil(filtered.length / 10))
  const currentPage = Math.min(page, totalPages - 1), visible = filtered.slice(currentPage * 10, currentPage * 10 + 10)
  const scopeKey = JSON.stringify(actionScope(context, kind, 'cancel'))
  useEffect(() => { setBatchAction(null); setPreview(null); setDiscard(null); setQuery(''); setFilter('all'); setPage(0) }, [scopeKey])
  const select = (action: InvestigationAction, values: InvestigationActionRecord[], checked: boolean) => lists[action].change(value => {
    let rows = value.rows.map(row => values.some(item => item.request.id === row.snapshot.id) ? { ...row, selected: checked } : row)
    if (checked) for (const item of values) if (!rows.some(row => row.snapshot.id === item.request.id)) rows = [...rows, { revision: newIdempotencyKey(), snapshot: requestSnapshot(item.request, item.title), selected: true }]
    if (rows.length > 20) throw new ActionSelectionLimit()
    return { ...value, rows }
  })
  const openSingleAction = (action: InvestigationAction, item: InvestigationActionRecord) => {
    if (blocked || unavailableAction(item.request, action) !== undefined) return
    const row: ActionRow = { revision: newIdempotencyKey(), snapshot: requestSnapshot(item.request, item.title), selected: true }
    setPreview({ action, rows: [row], standalone: true })
  }
  const issue = (row: ActionRow, action: InvestigationAction) => {
    const current = records.find(item => item.request.id === row.snapshot.id)?.request
    if (!sameSnapshot(row, current)) return '申请状态、费用或内容已变化，请重新核对'
    return current === undefined ? '申请已不存在' : unavailableAction(current, action)
  }
  const eligibleCounts = {
    cancel: records.filter(item => unavailableAction(item.request, 'cancel') === undefined).length,
    retry: records.filter(item => unavailableAction(item.request, 'retry') === undefined).length,
  }
  const hasFullPanelState = (action: InvestigationAction) => {
    const list = lists[action]
    return list.error || list.busy || list.draft?.intent != null || (list.draft?.rows.length ?? 0) > 0 || list.message !== ''
  }
  const hasResultOnlyState = (action: InvestigationAction) => {
    const list = lists[action]
    return !hasFullPanelState(action) && (list.draft?.results.length ?? 0) > 0
  }
  const activeCheckboxAction: InvestigationAction | null = batchAction
    ?? ((cancel.draft?.rows.length ?? 0) > 0 ? 'cancel' : (retry.draft?.rows.length ?? 0) > 0 ? 'retry' : null)
  const canExitBatch = batchAction !== null && lists[batchAction].draft?.intent == null && !lists[batchAction].busy

  return <section aria-label={text(['申请列表', 'Request list'])} className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3">
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h4 className="text-sm font-semibold">{text(['已开具', 'Issued'])}</h4>
        <p className="text-xs text-muted-foreground tabular-nums">{zh ? `共 ${records.length} 份申请 · ${records.filter(item => item.request.status === 'reported').length} 份待阅`
          : `${records.length} requests · ${records.filter(item => item.request.status === 'reported').length} unread`}</p>
      </div>
      {readOnly ? null : (
        <div className="flex flex-wrap items-center gap-1">
          {batchAction !== null ? (
            <Button disabled={!canExitBatch} onClick={() => setBatchAction(null)} size="xs" type="button" variant="secondary">
              {text(['退出批量', 'Exit batch'])}
            </Button>
          ) : (
            <>
              {eligibleCounts.cancel > 0 ? (
                <Button disabled={blocked} onClick={() => setBatchAction('cancel')} size="xs" type="button" variant="ghost">
                  {text(['批量取消', 'Batch cancel'])}
                </Button>
              ) : null}
              {eligibleCounts.retry > 0 ? (
                <Button disabled={blocked} onClick={() => setBatchAction('retry')} size="xs" type="button" variant="ghost">
                  {text(['批量重试', 'Batch retry'])}
                </Button>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
    <Input aria-label={text(['搜索申请', 'Search requests'])} placeholder={text(['搜索申请名称', 'Search request names'])} value={query} onChange={event => { setQuery(event.target.value); setPage(0) }} />
    <ToggleGroup data-view-switch="" aria-label={text(['筛选申请', 'Filter requests'])} className="max-w-full flex-wrap" value={[filter]} size="sm" variant="outline"
      onValueChange={values => { const value = values[0]; if (value === 'all' || value === 'unread' || value === 'progress') { setFilter(value); setPage(0) } }}>
      <ToggleGroupItem value="all">{text(['全部', 'All'])}</ToggleGroupItem>
      <ToggleGroupItem value="unread">{text(['待阅', 'Unread'])}</ToggleGroupItem>
      <ToggleGroupItem value="progress">{text(['进行中', 'In progress'])}</ToggleGroupItem>
    </ToggleGroup>
    {(['cancel', 'retry'] as const).map(action => {
      const list = lists[action], copy = actionLabels[action]
      const rows = list.draft?.rows ?? [], selected = rows.filter(row => row.selected)
      const showFullPanel = batchAction === action || hasFullPanelState(action)
      const showResultOnly = !showFullPanel && hasResultOnlyState(action)
      if (!showFullPanel && !showResultOnly) return null
      if (showResultOnly) {
        return <section aria-label={text(copy.results)} className="flex flex-col gap-1.5 rounded-md border bg-muted/40 p-2.5 text-xs" key={action} role="region">
          <div className="flex items-center justify-between gap-2">
            <p className="font-medium" role="status">{text(['本次办理已结束', 'This attempt has finished'])} · {text(['成功', 'Succeeded'])} {list.draft!.results.filter(item => item.status === 'success').length}/{list.draft!.results.length}</p>
            <Button aria-label={text(['关闭办理结果', 'Dismiss results'])} onClick={list.dismissResults} size="xs" type="button" variant="ghost">
              <XIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </div>
          {list.draft!.results.map(item => <p className="text-muted-foreground" key={item.revision}>{item.title}{text(['：', ': '])}{actionMessage(item.message, locale)}</p>)}
        </section>
      }
      return <div className="flex min-w-0 flex-col gap-2.5 rounded-md border bg-muted/40 p-2.5" key={action}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-medium">{text(copy.label)}{text(['申请', ' requests'])} · {text(['待处理', 'Pending'])} {rows.length}/20 · {text(['已选', 'Selected'])} {selected.length}</p>
          {rows.length > 0 || list.error ? (
            <Button disabled={pending} onClick={() => setDiscard(action)} size="xs" type="button" variant="ghost">{text(copy.discard)}</Button>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button disabled={blocked || selected.length === 0} onClick={() => setPreview({ action, rows: structuredClone(selected) })} size="xs" type="button">{text(copy.main)}</Button>
          <Button disabled={blocked || !visible.some(item => unavailableAction(item.request, action) === undefined)} onClick={() => select(action, visible.filter(item => unavailableAction(item.request, action) === undefined), true)} size="xs" type="button" variant="outline">{text(copy.selectPage)}</Button>
          {selected.length > 0 ? (
            <Button disabled={blocked} onClick={() => list.change(value => ({ ...value, rows: value.rows.map(row => ({ ...row, selected: false })) }))} size="xs" type="button" variant="ghost">{text(copy.clear)}</Button>
          ) : null}
        </div>
        {list.error ? <Alert variant="destructive"><AlertTitle>{text(['待处理清单存储不可用', 'Pending-list storage unavailable'])}</AlertTitle><AlertDescription className="flex flex-wrap items-center gap-2"><span>{text(['无法核对原操作，已停止写入。', 'The original action cannot be verified. Writes have stopped.'])}</span><Button onClick={list.reload} size="xs" type="button" variant="outline">{text(['重新读取清单', 'Reload pending list'])}</Button></AlertDescription></Alert> : null}
        {list.message ? <p role="status" className="text-xs text-muted-foreground">{actionMessage(list.message, locale)}</p> : null}
        {list.draft?.intent == null ? null : <Alert><AlertTitle>{text(copy.unknown)}</AlertTitle><AlertDescription><Button disabled={list.busy || list.error} onClick={() => void list.run(null)} size="xs" type="button">{text(copy.recover)}</Button></AlertDescription></Alert>}
        {rows.length === 0 ? null : <section aria-label={text(copy.pending)} className="flex flex-col gap-1.5 border-t pt-2">
          {rows.map(row => <div key={row.revision} className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
            <Field orientation="horizontal" className="min-w-0 flex-1"><Checkbox aria-label={`${text(copy.pendingItem)}${row.snapshot.title}`} checked={row.selected} disabled={blocked} onCheckedChange={checked => list.change(value => ({ ...value, rows: value.rows.map(item => item.revision === row.revision ? { ...item, selected: checked } : item) }))} /><FieldLabel className="truncate">{row.snapshot.title}</FieldLabel></Field>
            <div className="flex flex-wrap items-center gap-1">
              {issue(row, action) ? <Button disabled={blocked || !records.some(item => item.request.id === row.snapshot.id && unavailableAction(item.request, action) === undefined)} onClick={() => list.change(value => ({ ...value, rows: value.rows.map(item => item.revision !== row.revision ? item : { ...item, revision: newIdempotencyKey(), snapshot: requestSnapshot(records.find(record => record.request.id === row.snapshot.id)!.request, row.snapshot.title) }) }))} size="xs" type="button" variant="outline">{text(['重新核对本项', 'Review this item again'])}</Button> : null}
              <Button disabled={blocked} onClick={() => list.change(value => ({ ...value, rows: value.rows.filter(item => item.revision !== row.revision) }))} size="xs" type="button" variant="ghost" aria-label={`${text(copy.remove)}${row.snapshot.title}`}>{text(['移除项目', 'Remove item'])}</Button>
            </div>
            {issue(row, action) ? <p className="basis-full text-xs text-destructive">{actionMessage(issue(row, action), locale)}</p> : null}
          </div>)}
        </section>}
        {list.draft?.results.length ? <section aria-label={text(copy.results)} className="flex flex-col gap-1 border-t pt-2 text-xs" role="region">
          <div className="flex items-center justify-between gap-2">
            <p className="font-medium" role="status">{list.busy ? text(['办理中', 'Processing']) : list.draft.intent === null ? text(['本次办理已结束', 'This attempt has finished']) : text(['已停止，原结果待查明', 'Stopped; the original result is unknown'])} · {text(['成功', 'Succeeded'])} {list.draft.results.filter(item => item.status === 'success').length}/{list.draft.results.length}</p>
            {list.busy || list.draft.intent !== null ? null : (
              <Button aria-label={text(['关闭办理结果', 'Dismiss results'])} onClick={list.dismissResults} size="xs" type="button" variant="ghost">
                <XIcon aria-hidden="true" className="size-3.5" />
              </Button>
            )}
          </div>
          {list.draft.results.map(item => <p className="text-muted-foreground" key={item.revision}>{item.title}{text(['：', ': '])}{actionMessage(item.message, locale)}</p>)}
        </section> : null}
      </div>
    })}
    {visible.length === 0 ? <Empty><EmptyHeader><EmptyTitle>{text(['没有匹配的申请', 'No matching requests'])}</EmptyTitle><EmptyDescription>{text(['搜索为空不会删除申请记录。', 'Searching does not delete request records.'])}</EmptyDescription></EmptyHeader>
      <Button onClick={() => { setQuery(''); setFilter('all'); setPage(0) }} size="sm" type="button" variant="outline">{text(['查看全部申请', 'Show all requests'])}</Button>
    </Empty> : <ul className="flex flex-col gap-1.5">{visible.map(item => {
      const isSelected = selectedRequestId === item.request.id
      const canCancel = !blocked && unavailableAction(item.request, 'cancel') === undefined
      const canRetry = !blocked && unavailableAction(item.request, 'retry') === undefined
      const batchUnavail = activeCheckboxAction === null ? undefined : unavailableAction(item.request, activeCheckboxAction)
      return <li className={cn('flex flex-col gap-1.5 rounded-lg border p-2 transition-colors', isSelected ? 'border-primary/40 bg-accent/30' : 'border-border bg-card')} key={item.request.id}>
        <div className="flex min-w-0 items-center gap-1.5">
          {activeCheckboxAction === null ? null : (
            <Checkbox
              aria-label={`${text(actionLabels[activeCheckboxAction].select)}${item.title}`}
              checked={lists[activeCheckboxAction].draft?.rows.some(row => row.snapshot.id === item.request.id && row.selected) ?? false}
              className="shrink-0"
              disabled={blocked || batchUnavail !== undefined}
              onCheckedChange={checked => select(activeCheckboxAction, [item], checked)}
            />
          )}
          <Button aria-label={`${item.title} ${item.statusLabel}`} aria-pressed={isSelected} onClick={() => onSelectRequest(item.request.id)} size="sm" variant="ghost" className="h-auto min-w-0 flex-1 justify-between gap-2 px-1.5 py-1 whitespace-normal text-left">
            <span className="min-w-0 break-words font-medium">{item.title}</span>
            <Badge className="shrink-0" variant={item.request.status === 'reported' ? 'warning' : item.request.status === 'generation-failed' ? 'destructive' : item.request.status === 'acknowledged' ? 'success' : 'outline'}>{item.statusLabel}</Badge>
          </Button>
          {activeCheckboxAction !== null || (!canCancel && !canRetry) ? null : (
            <div className="flex shrink-0 items-center gap-1">
              {canRetry ? (
                <Button aria-label={`${text(['重试申请：', 'Retry request: '])}${item.title}`} onClick={() => openSingleAction('retry', item)} size="xs" type="button" variant="outline">
                  <RotateCcwIcon aria-hidden="true" data-icon="inline-start" />
                  {text(['重试', 'Retry'])}
                </Button>
              ) : null}
              {canCancel ? (
                <Button aria-label={`${text(['取消申请：', 'Cancel request: '])}${item.title}`} className="text-muted-foreground hover:text-destructive" onClick={() => openSingleAction('cancel', item)} size="xs" type="button" variant="ghost">
                  {text(['取消', 'Cancel'])}
                </Button>
              ) : null}
            </div>
          )}
        </div>
        {activeCheckboxAction !== null && batchUnavail !== undefined ? (
          <p className="pl-6 text-xs text-muted-foreground">{actionMessage(batchUnavail, locale)}</p>
        ) : null}
      </li>
    })}</ul>}
    {totalPages > 1 ? (
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <Button disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)} size="xs" type="button" variant="outline">{text(['上一页申请', 'Previous requests page'])}</Button>
        <span className="tabular-nums">{text(['第 ', 'Page '])}{currentPage + 1}/{totalPages}{text([' 页 · 每页10项', ' · 10 per page'])}</span>
        <Button disabled={currentPage + 1 >= totalPages} onClick={() => setPage(currentPage + 1)} size="xs" type="button" variant="outline">{text(['下一页申请', 'Next requests page'])}</Button>
      </div>
    ) : null}
    <Dialog open={preview !== null} onOpenChange={open => { if (!open) setPreview(null) }}>
      <DialogContent><DialogHeader><DialogTitle>{text(actionLabels[preview?.action ?? 'cancel'].preview)}</DialogTitle><DialogDescription>{context.patientName}{text([' · 同患者同次就诊，逐项办理。', ' · Requests for this patient and encounter are processed individually. '])}{preview?.action === 'cancel' ? text(['取消不等于退款；退款须按原交易另行办理。未知资金须先查明，有效医保待遇须先撤销。', 'Cancellation does not issue a refund; refunds must be handled separately against the original transaction. Resolve unknown funds and cancel active insurance benefits first.']) : text(['仅重试未取得结果且仍支持重试的申请。', 'Only eligible requests without a result will be retried.'])}</DialogDescription></DialogHeader>
        <div className="flex max-h-[55vh] flex-col gap-3 overflow-y-auto">{preview?.rows.map(row => <article className="rounded-md border p-3 text-sm" key={row.revision}><strong>{row.snapshot.title}</strong><p className="mt-1 text-xs text-muted-foreground">{text(requestStatusLabels[row.snapshot.status])} · {preview.action === 'cancel' ? text(['取消原因：不再需要', 'Reason: no longer needed']) : text(['重试取得结果', 'Retry to obtain a result'])}</p>{issue(row, preview.action) ? <p className="mt-1 text-xs text-destructive">{actionMessage(issue(row, preview.action), locale)}</p> : null}</article>)}</div>
        <DialogFooter>
          <Button onClick={() => setPreview(null)} type="button" variant="outline">{text(['返回', 'Back'])}</Button>
          <Button disabled={blocked || preview === null || preview.rows.some(row => issue(row, preview.action) !== undefined)} onClick={() => { if (preview) { const plan = preview; setPreview(null); void lists[plan.action].run(plan.rows, plan.standalone === true ? { standalone: true } : undefined) } }} type="button">{text(actionLabels[preview?.action ?? 'cancel'].confirm)}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={discard !== null} onOpenChange={open => { if (!open) setDiscard(null) }}><DialogContent><DialogHeader><DialogTitle>{text(['确认丢弃待处理清单', 'Confirm discarding the pending list'])}</DialogTitle><DialogDescription>{text(['将移除本动作的待处理项目；不会取消已开具申请，也不会删除正式记录。', 'This removes pending items for this action. It does not cancel issued requests or delete clinical records.'])}</DialogDescription></DialogHeader><DialogFooter><Button onClick={() => setDiscard(null)} type="button" variant="outline">{text(['保留清单', 'Keep list'])}</Button><Button disabled={pending} onClick={() => { if (discard && lists[discard].discard()) setDiscard(null) }} type="button" variant="destructive">{text(['确认丢弃', 'Confirm discard'])}</Button></DialogFooter></DialogContent></Dialog>
  </section>
}
