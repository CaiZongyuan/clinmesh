import { useState } from 'react'
import type { z } from 'zod'
import type { billingCaseSchema, paymentSimulatorRuleSchema, SessionContext } from '@clinmesh/contracts/his'
import { getHisOperation } from '@clinmesh/contracts/his-operations'
import { refundPreviewResponseSchema } from '@clinmesh/contracts/refunds'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { WorkspaceCard, useWorkspaceConfirmation } from '../../shell/workspace-card-layout.tsx'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { getRefundCase } from '../../shell/api-client.ts'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { formatFen, stableViewKey } from '../../shell/workspace-format.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'

export type FrozenRefund = { preview: z.infer<typeof refundPreviewResponseSchema>['data']; chargeVersion: number }
type Correction = { chargeItemId: string; chargeVersion: number; amountFen: number; reason: string }
function inputFen(value: string) {
  if (!/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(value.trim())) throw new Error('请输入正数金额，最多两位小数 / Enter a positive amount with at most two decimals')
  const [yuan = '0', fraction = ''] = value.trim().split('.')
  const amount = Number(yuan) * 100 + Number(fraction.padEnd(2, '0'))
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1_000_000_000) throw new Error('金额超出范围 / Amount outside supported range')
  return amount
}

export function BillingRefundPanel({ bill, session, locale, onChanged, disabled, frozen, onFrozenChange }: {
  bill: z.infer<typeof billingCaseSchema>; session: SessionContext; locale: WorkspaceLocale; onChanged: () => Promise<unknown>; disabled: boolean
  frozen: FrozenRefund | undefined; onFrozenChange: (caseId: string, frozen?: FrozenRefund) => void
}) {
  const text = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const scope = [session.actor.workspaceId, session.actor.epoch, session.actor.actorId] as const
  const queryKey = ['billing-refunds', ...scope, bill.caseId] as const
  const ledger = useQuery({ queryKey, queryFn: ({ signal }) => getRefundCase(bill.caseId, signal) })
  const [chargeId, setChargeId] = useState<string>()
  const charges = bill.charges.filter(charge => charge.category !== 'registration')
  const charge = charges.find(item => item.chargeItemId === chargeId) ?? charges[0]
  const [correctionAmount, setCorrectionAmount] = useState('')
  const [reason, setReason] = useState('')
  const [correction, setCorrection] = useState<Correction>()
  const [paymentId, setPaymentId] = useState<string | undefined>(frozen?.preview.sourceId)
  const [previousFrozenSourceId, setPreviousFrozenSourceId] = useState(frozen?.preview.sourceId)
  if (previousFrozenSourceId !== frozen?.preview.sourceId) {
    setPreviousFrozenSourceId(frozen?.preview.sourceId)
    if (frozen !== undefined) setPaymentId(frozen.preview.sourceId)
  }
  const selectedSourceId = frozen?.preview.sourceId ?? paymentId
  const source = selectedSourceId === undefined ? ledger.data?.sources[0] : ledger.data?.sources.find(item => item.sourceId === selectedSourceId)
  const [allocationId, setAllocationId] = useState<string | undefined>(frozen?.preview.chargeItemId)
  const allocations = source === undefined ? [] : source.kind === 'multi-charge' ? source.allocations : [source]
  const allocation = allocations.find(item => item.chargeItemId === (frozen?.preview.chargeItemId ?? allocationId))
    ?? (source?.kind === 'multi-charge' ? undefined : allocations[0])
  const chargeName = (id: string) => {
    const item = bill.charges.find(charge => charge.chargeItemId === id)
    return item === undefined ? id : locale === 'zh-CN' ? item.descriptionZh : item.descriptionEn
  }
  const sourceName = (index: number) => `${text('原收款', 'Payment')} ${index + 1}`
  const frozenSourceIndex = frozen === undefined ? -1 : ledger.data?.sources.findIndex(item => item.sourceId === frozen.preview.sourceId) ?? -1
  const frozenSourceName = frozenSourceIndex < 0 ? text('已冻结的原收款', 'Frozen original payment') : sourceName(frozenSourceIndex)
  const [refundAmount, setRefundAmount] = useState('')
  const [rule, setRule] = useState<z.infer<typeof paymentSimulatorRuleSchema>>('success')
  const setFrozen = (value?: FrozenRefund) => onFrozenChange(bill.caseId, value)
  const [recoverId, setRecoverId] = useState<string>()
  const [inputError, setInputError] = useState<string>()
  const refresh = async () => { await Promise.all([queryClient.invalidateQueries({ queryKey }), onChanged()]) }
  const write = useInpatientWriteIntent(session, async (command, response) => {
    if (command.operation === 'billing.charge.adjust') { setCorrection(undefined); setCorrectionAmount(''); setReason(''); setFrozen(undefined) }
    if ((command.operation === 'refund.preview' || command.operation === 'refund.allocation.preview') && command.caseId === bill.caseId) setFrozen({ preview: refundPreviewResponseSchema.parse(response).data, chargeVersion: command.input.chargeVersion })
    if (command.operation === 'refund.confirm') { setFrozen(undefined); setRefundAmount('') }
    await refresh()
    if (command.operation === 'refund.recover') setRecoverId(undefined)
  })
  const preview = () => {
    try {
      const originalCharge = bill.charges.find(item => item.chargeItemId === allocation?.chargeItemId)
      if (source === undefined || originalCharge === undefined) throw new Error(messages.paymentUnavailable)
      setInputError(undefined)
      setCorrection(undefined)
      write.mutation.mutate({ operation: source.kind === 'multi-charge' ? 'refund.allocation.preview' : 'refund.preview', caseId: bill.caseId, input: { paymentId: source.sourceId,
        amountFen: inputFen(refundAmount), expectedSourceVersion: source.version, simulatorRule: rule,
        chargeItemId: originalCharge.chargeItemId, chargeVersion: originalCharge.chargeVersion } })
    } catch (failure) { setInputError(failure instanceof Error ? failure.message : messages.operationFailed) }
  }
  const recover = (refundId: string) => {
    const attempt = ledger.data?.refunds.find(item => item.refundId === refundId)
    const originalCharge = bill.charges.find(item => `outpatient-charge:${item.chargeItemId}` === attempt?.basisId)
    if (attempt === undefined || originalCharge === undefined) { setInputError(messages.paymentUnavailable); return }
    write.mutation.mutate({ operation: 'refund.recover', caseId: bill.caseId, input: { refundId, expectedRefundVersion: attempt.version,
      chargeItemId: originalCharge.chargeItemId, chargeVersion: originalCharge.chargeVersion } })
  }
  const busy = write.blocked || disabled
  const requestPending = write.mutation.isPending
  const confirmationScope = stableViewKey({ accountId: session.user.id, actor: session.actor, caseId: bill.caseId })
  const correctionFocus = useWorkspaceConfirmation({ open: correction !== undefined, pending: requestPending, disabled: busy, scope: confirmationScope, onCancel: () => setCorrection(undefined) })
  const refundFocus = useWorkspaceConfirmation({ open: frozen !== undefined, pending: requestPending, disabled: busy, scope: confirmationScope, onCancel: () => setFrozen(undefined) })
  const recoveryFocus = useWorkspaceConfirmation({ open: recoverId !== undefined, pending: requestPending, disabled: busy, scope: confirmationScope, onCancel: () => setRecoverId(undefined) })
  const error = write.storageFailure ?? [ledger, write.mutation].find(item => item.isError)?.error
  const pendingCommand = write.pending?.command
  const ownPending = pendingCommand?.operation === 'billing.charge.adjust' ? pendingCommand.input.caseId === bill.caseId
    : (pendingCommand?.operation === 'refund.preview' || pendingCommand?.operation === 'refund.allocation.preview' || pendingCommand?.operation === 'refund.confirm' || pendingCommand?.operation === 'refund.recover') && pendingCommand.caseId === bill.caseId
  const ownPendingHighRisk = ownPending && pendingCommand !== undefined && pendingCommand.operation !== 'scenario.advance-time' && getHisOperation(pendingCommand.operation).risk === 'high-risk-write'
  const feedback = <>
    {write.pending === null ? null : <Alert><AlertTitle>{text('原操作结果待确认', 'Original operation awaiting confirmation')}</AlertTitle><AlertDescription>
      {ownPending ? text('已保留原操作、幂等键及完整输入。恢复时先查询原回执，再按原意图恢复。', 'The original command, key and input are saved. Recovery checks its receipt first.') : text('当前岗位有其他待确认操作，请返回原患者或操作入口恢复。', 'Return to the original patient or operation to resolve the pending command.')}
    </AlertDescription></Alert>}
    {ownPending ? <Button data-agent-confirm={ownPendingHighRisk ? text('恢复原费用更正或退款', 'Recover original correction or refund') : undefined} disabled={write.mutation.isPending} variant="outline" onClick={() => write.mutation.mutate(undefined)}>{text('恢复原费用更正或退款', 'Recover original correction or refund')}</Button> : null}
    {error === undefined && inputError === undefined ? null : <Alert variant="destructive"><AlertTitle>{messages.operationFailed}</AlertTitle><AlertDescription>{inputError ?? (error === undefined ? '' : getWorkspaceErrorMessage(error, messages))}</AlertDescription></Alert>}
  </>
  const outcome = (value: string) => value === 'success' ? text('退款成功', 'Refund succeeded') : value === 'declined' ? text('退款被拒绝', 'Refund declined') : text('退款结果未知', 'Refund result unknown')
  const recovery = ledger.data?.refunds.find(item => item.refundId === recoverId)
  const hasPaymentHistory = ledger.data !== undefined && (ledger.data.sources.length > 0 || ledger.data.refunds.length > 0)
  return <section aria-label={text('费用更正与退款', 'Fee corrections and refunds')} className="flex min-w-0 flex-col gap-4">
    <WorkspaceCard title={text('费用更正', 'Fee corrections')} description={text('费用冲减与资金退款分别记录，保留原费用、原交易及临床执行事实。', 'Fee corrections and money refunds preserve original charges, payments and clinical execution.')}>
      {ledger.isPending ? <Skeleton className="h-16 w-full" /> : ledger.isError ? <Button variant="outline" onClick={() => void ledger.refetch()}>{text('重试读取费用账本', 'Retry billing ledger')}</Button> : null}
      {ledger.data === undefined ? null : <div className="flex min-w-0 flex-col gap-4">
        <p className="text-sm tabular-nums">{text('累计冲减', 'Fee reductions')} {formatFen(ledger.data.adjustedFen, locale)}</p>
        {ledger.data.adjustments.map(item => <p className="break-all text-sm" key={item.adjustmentId}>{formatFen(item.amountFen, locale)} · {item.reason}</p>)}
        <FieldGroup>
          <Field><FieldLabel htmlFor="correction-charge">{text('原费用项目', 'Original charge')}</FieldLabel><WorkspaceSelect id="correction-charge" wrapLabels disabled={busy} value={charge?.chargeItemId ?? null} items={charges.map(item => ({ value: item.chargeItemId, label: locale === 'zh-CN' ? item.descriptionZh : item.descriptionEn }))} onValueChange={value => { setChargeId(value ?? undefined); setCorrection(undefined) }} /></Field>
          <Field><FieldLabel htmlFor="correction-amount">{text('费用冲减金额（元）', 'Fee reduction (CNY)')}</FieldLabel><Input id="correction-amount" inputMode="decimal" value={correctionAmount} disabled={busy} onInput={event => { setCorrectionAmount(event.currentTarget.value); setCorrection(undefined) }} /></Field>
          <Field><FieldLabel htmlFor="correction-reason">{text('费用更正原因', 'Reason for correction')}</FieldLabel><Input id="correction-reason" value={reason} maxLength={1000} disabled={busy} onInput={event => { setReason(event.currentTarget.value); setCorrection(undefined) }} /></Field>
        </FieldGroup>
        <Button ref={correctionFocus.triggerRef} focusableWhenDisabled className="w-fit self-start data-disabled:border-dashed data-disabled:bg-muted data-disabled:text-muted-foreground data-disabled:opacity-100" disabled={busy || charge === undefined || reason.trim().length < 5 || correctionAmount === ''} variant="outline" onClick={() => {
          try { if (charge !== undefined) { correctionFocus.captureTrigger(); write.mutation.reset(); setFrozen(undefined); setCorrection({ chargeItemId: charge.chargeItemId, chargeVersion: charge.chargeVersion, amountFen: inputFen(correctionAmount), reason: reason.trim() }); setInputError(undefined) } }
          catch (failure) { setInputError(failure instanceof Error ? failure.message : messages.operationFailed) }
        }}>{text('记录费用更正', 'Record fee correction')}</Button>
        {correction === undefined ? null : <section role="region" aria-label={text('确认费用更正', 'Confirm fee correction')} className="flex flex-col gap-3 rounded-md border bg-muted/30 p-3" onKeyDown={correctionFocus.onKeyDown}>
          <h4 className="font-semibold">{text('确认费用更正', 'Confirm fee correction')}</h4>
          <p className="text-sm">{text('核对冲减金额及原因。本次操作不退款、不撤销临床执行。', 'Review the reduction and reason. Money and clinical execution are separate.')}</p>
          <p className="tabular-nums">{formatFen(correction.amountFen, locale)} · {correction.reason}</p>
          {feedback}
          <div className="flex flex-wrap justify-end gap-2"><Button variant="outline" disabled={requestPending} onClick={() => setCorrection(undefined)}>{messages.cancel}</Button>
            <Button data-agent-confirm={text('确认费用更正', 'Confirm fee correction')} ref={correctionFocus.confirmRef} disabled={busy} onClick={() => write.mutation.mutate({ operation: 'billing.charge.adjust', input: { ...correction, caseId: bill.caseId } })}>{text('确认费用更正', 'Confirm fee correction')}</Button></div>
        </section>}
      </div>}
    </WorkspaceCard>
    {hasPaymentHistory && ledger.data !== undefined ? <WorkspaceCard title={text('退款', 'Refunds')}>
      <div className="flex min-w-0 flex-col gap-4">
        <ol aria-label={text('退费办理步骤', 'Refund workflow steps')} className="grid grid-cols-1 gap-2 rounded-lg border bg-muted/20 p-2 text-xs sm:grid-cols-3">
          <li className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium ${frozen === undefined && recoverId === undefined ? 'bg-primary/10 text-primary' : 'text-muted-foreground'}`}>
            <span>① {text('选择退费项目与原因', 'Select refund item & reason')}</span>
          </li>
          <li className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium ${frozen !== undefined ? 'bg-primary/10 text-primary' : 'text-muted-foreground'}`}>
            <span>② {text('确认原路退回金额', 'Confirm original-route refund')}</span>
          </li>
          <li className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium ${ledger.data.refundedFen > 0 && frozen === undefined ? 'bg-success/10 text-success' : 'text-muted-foreground'}`}>
            <span>③ {text('完成冲正与退费', 'Complete reversal & refund')}</span>
          </li>
        </ol>
        <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
          <div><dt>{text('累计已退', 'Refunded')}</dt><dd className="tabular-nums">{formatFen(ledger.data.refundedFen, locale)}</dd></div>
          <div><dt>{text('未知退款预占', 'Reserved refunds')}</dt><dd className="tabular-nums">{formatFen(ledger.data.reservedFen, locale)}</dd></div>
        </dl>
        {ledger.data.sources.length === 0 ? <p className="text-sm">{text('尚无可关联的成功原交易。', 'No successful original payment is available.')}</p> : <>
          <FieldGroup>
            <Field><FieldLabel htmlFor="refund-source">{text('退款关联原交易', 'Original payment')}</FieldLabel><WorkspaceSelect id="refund-source" disabled={busy} value={source?.sourceId ?? null} items={ledger.data.sources.map((item, index) => ({ value: item.sourceId, label: `${sourceName(index)} · ${text('可退', 'Refundable')} ${formatFen(item.refundableFen, locale)}` }))} onValueChange={value => { setPaymentId(value ?? undefined); setAllocationId(undefined); setFrozen(undefined) }} /></Field>
            {source?.kind === 'multi-charge' ? <Field><FieldLabel htmlFor="refund-allocation">{text('原收款项目', 'Original payment allocation')}</FieldLabel><WorkspaceSelect id="refund-allocation" wrapLabels disabled={busy} value={allocation?.chargeItemId ?? null}
              items={allocations.map(item => ({ value: item.chargeItemId, label: `${chargeName(item.chargeItemId)} · ${text('原收', 'Collected')} ${formatFen(item.amountFen, locale)} · ${text('可退', 'Refundable')} ${formatFen(item.refundableFen, locale)}` }))}
              onValueChange={value => { setAllocationId(value ?? undefined); setFrozen(undefined) }} /></Field> : null}
            <Field><FieldLabel htmlFor="refund-amount">{text('本次退款金额（元）', 'Refund amount (CNY)')}</FieldLabel><Input id="refund-amount" inputMode="decimal" disabled={busy} value={refundAmount} onInput={event => { setRefundAmount(event.currentTarget.value); setFrozen(undefined) }} /></Field>
            <Field><FieldLabel htmlFor="refund-rule">{text('退款处理结果', 'Refund channel result')}</FieldLabel><WorkspaceSelect id="refund-rule" disabled={busy} value={rule} onValueChange={value => { setRule(value ?? 'success'); setFrozen(undefined) }} items={[
              { value: 'success', label: messages.simulatorSuccess }, { value: 'decline', label: messages.simulatorDecline },
              { value: 'ambiguous', label: messages.simulatorAmbiguous }, { value: 'ambiguous-decline', label: messages.simulatorAmbiguousDecline },
              { value: 'ambiguous-pending', label: messages.simulatorAmbiguousPending },
            ]} /></Field>
          </FieldGroup>
          <Button ref={node => { refundFocus.triggerRef.current = node; recoveryFocus.triggerRef.current = node }} focusableWhenDisabled className="w-fit self-start data-disabled:border border-transparent data-disabled:border-dashed data-disabled:border-border data-disabled:bg-muted data-disabled:text-muted-foreground data-disabled:opacity-100" disabled={busy || source === undefined || allocation === undefined || allocation.refundableFen === 0 || source.reservedFen > 0 || refundAmount === ''} onClick={() => { refundFocus.captureTrigger(); preview() }}>{text('预览退款', 'Preview refund')}</Button>
        </>}
        {frozen === undefined ? null : <section role="region" aria-label={text('确认退款', 'Confirm refund')} className="flex flex-col gap-3 rounded-md border bg-muted/30 p-3" onKeyDown={refundFocus.onKeyDown}>
          <h4 className="font-semibold">{text('确认退款', 'Confirm refund')}</h4><p className="text-sm">{text('按本次冻结预览退款。未知结果需查询原尝试。', 'Submit the frozen refund. Query the original attempt if its result is unknown.')}</p>
          <p className="break-all tabular-nums">{frozenSourceName} · {chargeName(frozen.preview.chargeItemId)} · {formatFen(frozen.preview.amountFen, locale)}</p>
          {feedback}
          <div className="flex flex-wrap justify-end gap-2"><Button variant="outline" disabled={requestPending} onClick={() => setFrozen(undefined)}>{messages.cancel}</Button>
            <Button data-agent-confirm={text('确认退款', 'Confirm refund')} ref={refundFocus.confirmRef} disabled={busy} onClick={() => write.mutation.mutate({ operation: 'refund.confirm', caseId: bill.caseId, input: { previewId: frozen.preview.previewId, commitToken: frozen.preview.commitToken, chargeItemId: frozen.preview.chargeItemId, chargeVersion: frozen.chargeVersion } })}>{text('确认退款', 'Confirm refund')}</Button></div>
        </section>}
        {ledger.data.refunds.map(item => <div className="flex min-w-0 flex-col gap-2 rounded-md border p-3" key={item.refundId}>
          <Badge variant={item.outcome === 'success' ? 'secondary' : 'outline'}>{outcome(item.outcome)}</Badge>
          <p className="break-all text-sm tabular-nums">{formatFen(item.amountFen, locale)}</p>
          <p className="text-sm">{chargeName(item.basisId.slice('outpatient-charge:'.length))}</p>
          {item.tenders === undefined ? null : <p className="text-sm">{item.tenders.map(tender => `${tender.method === 'cash' ? messages.tenderCash : tender.method === 'bank-card' ? messages.tenderCard : messages.tenderMobile} ${formatFen(tender.amountFen, locale)}`).join(' + ')}</p>}
          {item.outcome === 'ambiguous' ? <Button focusableWhenDisabled className="data-disabled:opacity-50" disabled={busy} variant="outline" onClick={() => { recoveryFocus.captureTrigger(); setCorrection(undefined); setFrozen(undefined); setRecoverId(item.refundId) }}>{text('查询原退款结果', 'Query original refund')}</Button> : null}
        </div>)}
        {recoverId === undefined ? null : <section role="region" aria-label={text('查询原退款结果', 'Query original refund')} className="flex flex-col gap-3 rounded-md border bg-muted/30 p-3" onKeyDown={recoveryFocus.onKeyDown}>
          <h4 className="font-semibold">{text('查询原退款结果', 'Query original refund')}</h4><p className="text-sm">{text('只查询已记录的退款，不另发退款。', 'Query this recorded refund without sending another refund.')}</p>
          <p className="break-all tabular-nums">{formatFen(recovery?.amountFen ?? 0, locale)}</p>
          {feedback}
          <div className="flex flex-wrap justify-end gap-2"><Button variant="outline" disabled={requestPending} onClick={() => setRecoverId(undefined)}>{messages.cancel}</Button>
            <Button data-agent-confirm={text('查询原退款结果', 'Query original refund')} ref={recoveryFocus.confirmRef} disabled={busy} onClick={() => recover(recoverId)}>{text('查询原退款结果', 'Query original refund')}</Button></div>
        </section>}
      </div>
    </WorkspaceCard> : null}
    {correction === undefined && frozen === undefined && recoverId === undefined ? feedback : null}
  </section>
}
