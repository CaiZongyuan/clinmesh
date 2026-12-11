import type { ClinicalChangesetGroupView } from '@clinmesh/contracts/clinical-proposal'
import type { InpatientOrder } from '@clinmesh/contracts/inpatient-clinical'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InpatientDraftFields, inpatientGroupEdit, useInpatientChangeset } from '../clinical-proposal/index.ts'

function stopValue(group: ClinicalChangesetGroupView, field: string): unknown {
  return group.payload[field] ?? group.agentDrafts.findLast(draft => draft.fieldPath === `inpatientOrder.${field}`)?.value
}

export function InpatientStopDraft({ order, locale, disabled }: { order: InpatientOrder; locale: WorkspaceLocale; disabled: boolean }) {
  const controller = useInpatientChangeset(), [starting, setStarting] = useState(false), [error, setError] = useState('')
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const groups = controller?.changeset?.groups.filter(group => group.groupKind === 'inpatient-order' && group.orderAction === 'request-stop' && stopValue(group, 'orderId') === order.id && ['draft', 'queued', 'executing', 'failed', 'ambiguous'].includes(group.status)) ?? []
  const unavailable = disabled || !controller || controller.changesetQuery.isPending || controller.changesetQuery.isError || controller.signMutation.isPending || controller.recoverMutation.isPending || controller.changeset?.status === 'executing'
  const eligible = ['signed', 'verified'].includes(order.state)
  const start = async () => {
    if (!controller || unavailable || controller.hasPendingEditFailure || groups.length) return
    setStarting(true)
    try { await controller.enqueueEdit([inpatientGroupEdit({ groupId: crypto.randomUUID(), groupKind: 'inpatient-order', orderAction: 'request-stop' }, { orderId: order.id, expectedOrderVersion: order.version })]) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setStarting(false) }
  }
  return <div className="flex flex-col gap-2" data-agent-single-track="true">
    {!groups.length && eligible ? <Button data-agent-confirm size="sm" variant="outline" disabled={unavailable || starting || controller?.hasPendingEditFailure} onClick={() => { void start() }}>{t('停嘱', 'Stop order')}</Button> : null}
    {groups.filter(group => group.status === 'draft').map(group => <div key={group.groupId} className="flex flex-col gap-2">
      <InpatientDraftFields group={group} fields={[{ key: 'reason', label: t('停嘱理由', 'Stop reason') }]} locale={locale} disabled={unavailable} />
      {stopValue(group, 'expectedOrderVersion') !== order.version || group.agentDrafts.some(draft => draft.stale && ['inpatientOrder.orderId', 'inpatientOrder.expectedOrderVersion'].includes(draft.fieldPath)) ? <div className="flex flex-wrap items-center gap-2 text-xs text-warning"><span>{t('请核对当前医嘱后更新停嘱依据', 'Review the current order before updating the stop request')}</span><Button data-agent-confirm size="xs" variant="outline" disabled={unavailable || starting || !eligible} onClick={() => controller?.editMutation.mutate({ edits: [inpatientGroupEdit(group, { orderId: order.id, expectedOrderVersion: order.version })], options: { expectedRev: controller.changeset?.rev ?? 0 } })}>{t('重新核对医嘱', 'Review current order')}</Button></div> : null}
      <div className="flex flex-wrap gap-1">{[{ zh: '疗程结束', en: 'Course complete' }, { zh: '病情好转', en: 'Condition improved' }, { zh: '调整治疗', en: 'Treatment adjusted' }].map(reason => <Button key={reason.zh} data-agent-confirm variant="outline" size="xs" disabled={unavailable || starting || !eligible} onClick={() => controller?.editMutation.mutate({ edits: [inpatientGroupEdit(group, { reason: locale === 'zh-CN' ? reason.zh : reason.en })], options: { expectedRev: controller.changeset?.rev ?? 0 } })}>{t(reason.zh, reason.en)}</Button>)}</div>
    </div>)}
    {error ? <p role="alert">{error}</p> : null}
  </div>
}

export function InpatientUnmatchedStopDrafts({ orders, locale, disabled }: { orders: readonly InpatientOrder[]; locale: WorkspaceLocale; disabled: boolean }) {
  const controller = useInpatientChangeset(), t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const groups = controller?.changeset?.groups.filter(group => group.groupKind === 'inpatient-order' && group.orderAction === 'request-stop' && group.status === 'draft' && !orders.some(order => order.id === stopValue(group, 'orderId'))) ?? []
  if (!groups.length) return null
  return <section aria-label={t('未匹配的停嘱建议', 'Unmatched stop suggestions')} className="flex flex-col gap-2">{groups.map(group => <Alert key={group.groupId}><AlertDescription><p>{t('未找到建议对应的住院医嘱', 'The inpatient order for this suggestion could not be found')}</p>{typeof stopValue(group, 'reason') === 'string' ? <p>{String(stopValue(group, 'reason'))}</p> : null}<Button data-agent-confirm size="sm" variant="outline" disabled={disabled || controller?.editMutation.isPending || controller?.signMutation.isPending || controller?.recoverMutation.isPending || controller?.changeset?.status === 'executing'} onClick={() => controller?.editMutation.mutate({ edits: [{ groupId: group.groupId, groupKind: 'inpatient-order', orderAction: 'request-stop', action: 'discard-group' }], options: { expectedRev: controller.changeset?.rev ?? 0 } })}>{t('丢弃建议', 'Discard suggestion')}</Button></AlertDescription></Alert>)}</section>
}
