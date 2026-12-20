import type { EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { useEffect, useRef, useState } from 'react'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { inpatientGroupEdit, useInpatientChangeset } from '../clinical-proposal/index.ts'
import { legacyStopDraftKey, orderDose, orderDraftKey, readLegacyStopDraft, readOrderDraft } from '../pharmacy/index.ts'
import { readLegacyPostopDrafts } from './inpatient-postop-drafts.ts'
import { investigationDraftKey, readInvestigationDraft } from '../diagnostics/index.ts'

function detect(session: SessionContext, admission: InpatientAdmission) {
  const edits: EditGroupInput[] = [], keys: string[] = [], invalidKeys: string[] = []
  let readFailed = false
  const read = <T,>(key: string | undefined, load: () => T): T | undefined => {
    try { return load() } catch { readFailed = true; if (key) invalidKeys.push(key); return undefined }
  }
  const orderKey = orderDraftKey(session, admission), investigationKey = investigationDraftKey(session, admission), stopKey = legacyStopDraftKey(session, admission)
  const orders = read(orderKey, () => readOrderDraft(session, admission))
  const investigations = read(investigationKey, () => {
    const draft = readInvestigationDraft(investigationKey)
    if (draft.rows.some(row => row.attempt && row.attempt.input.admissionId !== admission.id)) throw new Error('Legacy investigation admission changed')
    return draft
  })
  const stops = read(stopKey, () => readLegacyStopDraft(session, admission)), postoperative = read(undefined, () => readLegacyPostopDrafts(session, admission))
  const postop = postoperative?.drafts ?? []
  invalidKeys.push(...postoperative?.invalidKeys ?? [])
  const orderRows = [...orders?.rows ?? [], ...postop.flatMap(entry => entry.draft.orders)]
  const investigationRows = [...investigations?.rows ?? [], ...postop.flatMap(entry => entry.draft.investigations)]
  keys.push(...postop.filter(entry => entry.draft.orders.length + entry.draft.investigations.length > 0).map(entry => entry.key))
  const attempts = [...orderRows.flatMap(row => row.attempt ? [{ command: { operation: 'inpatient.order.issue' as const, input: row.attempt.input }, idempotencyKey: row.attempt.idempotencyKey, display: row.pick.item.display }] : []), ...investigationRows.flatMap(row => row.attempt ? [{ command: { operation: 'inpatient.investigation.issue' as const, input: row.attempt.input }, idempotencyKey: row.attempt.idempotencyKey, display: row.item.display }] : []), ...stops?.attempts ?? []]
  for (const row of orderRows) {
    const dose = orderDose(row)
    edits.push(inpatientGroupEdit({ groupId: `legacy-issue-${row.id}`, groupKind: 'inpatient-order', orderAction: 'issue' }, {
      kind: row.pick.kind, duration: row.duration, catalogItemId: row.pick.item.id, catalogVersion: row.pick.item.version,
      doseQuantity: row.pick.kind === 'service' ? row.serviceQuantity ?? 1 : dose && 'quantity' in dose ? dose.quantity : undefined,
      ...(row.pick.kind === 'medication' ? { doseText: row.doseText, frequencyCode: row.frequencyCode, routeCode: row.routeCode, reason: row.instructions } : {}),
      surgeryExecutionId: row.surgeryExecutionId,
    }))
  }
  if (orders?.rows.length) keys.push(orderKey)
  for (const row of investigationRows) edits.push(inpatientGroupEdit({ groupId: `legacy-investigation-${row.id}`, groupKind: 'inpatient-order', orderAction: 'investigation-issue' }, {
    investigationKind: row.item.kind, catalogVersion: row.item.version, ...(row.item.kind === 'laboratory' ? { catalogItemId: row.item.id, indicationCode: row.indicationCode } : { serviceId: row.item.id, indication: row.indication }), surgeryExecutionId: row.surgeryExecutionId,
  }))
  if (investigations?.rows.length) keys.push(investigationKey)
  for (const row of stops?.rows ?? []) edits.push(inpatientGroupEdit({ groupId: `legacy-stop-${row.id}`.slice(0, 128), groupKind: 'inpatient-order', orderAction: 'request-stop' }, { orderId: row.orderId, expectedOrderVersion: row.expectedOrderVersion, reason: row.reason }))
  if (stops?.rows.length) keys.push(stops.key)
  return { edits, keys, invalidKeys, readFailed: readFailed || invalidKeys.length > 0, unresolved: attempts.length > 0, attempts }
}

export function InpatientLegacyDraftMigration({ admission, session, locale, disabled = false, write }: { admission: InpatientAdmission; session: SessionContext; locale: WorkspaceLocale; disabled?: boolean; write?: ReturnType<typeof useInpatientWriteIntent> }) {
  const controller = useInpatientChangeset(), t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const empty: ReturnType<typeof detect> = { edits: [], keys: [], invalidKeys: [], readFailed: false, unresolved: false, attempts: [] }
  const readDetection = () => {
    try {
      const value = detect(session, admission)
      return { value, error: value.readFailed ? t('本地草稿无法读取，请核查原草稿。', 'Local drafts could not be read.') : '' }
    } catch { return { value: { ...empty, readFailed: true }, error: t('本地草稿无法读取，请核查原草稿。', 'Local drafts could not be read.') } }
  }
  const [detection, setDetection] = useState(readDetection), [pending, setPending] = useState(false), [error, setError] = useState('')
  const refreshDetection = () => {
    const next = readDetection()
    if (!next.value.unresolved && !next.value.readFailed) for (const key of detection.value.keys) if (!next.value.keys.includes(key)) sessionStorage.removeItem(key)
    setDetection(next)
  }
  useEffect(() => {
    if (disabled || pending || !detection.value.unresolved) return
    try { const next = detect(session, admission); if (!next.unresolved) refreshDetection() }
    catch { setError(t('本地草稿无法读取，请核查原草稿。', 'Local drafts could not be read.')) }
  }, [admission, disabled, pending, session])
  const clear = () => {
    for (const key of new Set([...detection.value.keys, ...detection.value.invalidKeys])) sessionStorage.removeItem(key)
    setDetection({ value: empty, error: '' })
    setError('')
  }
  const migrate = async () => {
    if (!controller || detection.value.unresolved || detection.value.readFailed) return
    setPending(true)
    try {
      const fresh = await controller.refreshChangeset()
      if (!mounted.current) return
      const edits = detection.value.edits.filter(edit => !fresh?.groups.some(group => group.groupId === edit.groupId))
      for (let index = 0; index < edits.length; index += 16) {
        if (!mounted.current) return
        await controller.enqueueEdit(edits.slice(index, index + 16))
      }
      if (mounted.current) clear()
    } catch (error) { if (mounted.current) setError(getWorkspaceErrorMessage(error instanceof Error ? error : new Error(), getWorkspaceMessages(locale))) }
    finally { if (mounted.current) setPending(false) }
  }
  const recover = async (attempt: ReturnType<typeof detect>['attempts'][number]) => {
    if (!write) return
    setPending(true)
    try { await write.mutation.mutateAsync({ ...attempt.command, idempotencyKey: attempt.idempotencyKey, recoverOriginal: true, isCurrent: () => mounted.current }) }
    catch (error) { if (mounted.current) setError(getWorkspaceErrorMessage(error instanceof Error ? error : new Error(), getWorkspaceMessages(locale))) }
    finally {
      if (mounted.current) {
        try { refreshDetection() } catch { setError(t('本地草稿无法读取，请核查原草稿。', 'Local drafts could not be read.')) }
        setPending(false)
      }
    }
  }
  if (!controller || session.actor.roleCode !== 'inpatient-doctor') return null
  if (!detection.value.edits.length && !detection.value.attempts.length && !detection.error) return null
  return <section aria-label={t('本地草稿迁入', 'Import local drafts')} className="flex flex-col gap-2 rounded-md border border-info/40 p-3">
    {detection.value.edits.length > 0 || detection.value.invalidKeys.length > 0 ? <div className="flex flex-wrap items-center gap-2">
      {detection.value.edits.length > 0 ? <><span>{t(`发现未提交的本地草稿（${detection.value.edits.length} 项）`, `${detection.value.edits.length} local drafts found`)}</span><Button data-agent-confirm size="sm" disabled={disabled || pending || detection.value.unresolved || detection.value.readFailed} onClick={() => { void migrate() }}>{t('迁入', 'Import')}</Button></> : null}
      <Button data-agent-confirm size="sm" variant="outline" disabled={disabled || pending || detection.value.unresolved} onClick={() => { try { clear() } catch { setError(t('本地草稿清除失败，请重试。', 'Could not clear local drafts.')) } }}>{t('丢弃', 'Discard')}</Button>
    </div> : null}
    {detection.value.unresolved ? <div className="flex flex-col gap-2"><p role="status">{t('请先恢复原住院操作，再迁入未提交草稿。', 'Recover the original inpatient operation before importing drafts.')}</p>{write ? detection.value.attempts.map(attempt => <Button key={attempt.idempotencyKey} data-agent-confirm size="sm" variant="outline" disabled={pending || write.mutation.isPending || write.storageFailure !== null} onClick={() => { void recover(attempt) }}>{t(`恢复原操作：${attempt.display}`, `Recover original: ${attempt.display}`)}</Button>) : null}</div> : null}
    {error || detection.error ? <Alert variant="destructive"><AlertDescription>{error || detection.error}</AlertDescription></Alert> : null}
  </section>
}
