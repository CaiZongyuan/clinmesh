import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { z } from 'zod'
import { formatMedicationRoute } from '@clinmesh/core/medication-safety'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import type { inpatientMedicationSchema, inpatientServiceSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@clinmesh/ui/components/alert-dialog'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { formatMedicationSpec } from './medication-format.ts'
import { OrderComposerFooter, OrderComposerLayout } from '../../shell/order-composer-layout.tsx'
import { InpatientOrderPicker, type InpatientOrderPick } from './inpatient-order-picker.tsx'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ApiClientError, newIdempotencyKey } from '../../shell/api-client.ts'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { ClinicalQualityBanner } from '../cds/index.ts'
import { InpatientCommandRejection, OriginalContinuationUnreadable, type useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { subscribeIssueDraftSettlement } from '../../shell/inpatient-issue-draft-settlement.ts'
import { orderSetExcludedIds, OrderSetSelectorBar } from './order-set-selector.tsx'
import { getBatchFailureMessage, getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { inpatientFrequencyLabel } from '../../shell/inpatient-labels.ts'
import {
  MedicationInsertTriggerButton,
  MedicationPackageInsertSheet,
  type MedicationPackageInsertTarget,
} from './medication-package-insert-sheet.tsx'
import { orderBatchLimit, orderDose, orderDraftKey, orderDraftSchema, orderSelection, readOrderDraft, saveOrderDraft, type OrderAttempt, type OrderDraft, type OrderDraftRow } from './inpatient-order-drafts.ts'
import { InpatientOrderRowEstimate } from './inpatient-order-row-estimate.tsx'

const emptyDraft = (): OrderDraft => ({ rows: [], successes: [] })
type Props = {
  open: boolean; onOpenChange(open: boolean): void; active: boolean; session: SessionContext; admission: InpatientAdmission
  encounterVersion: string; diagnosed: boolean; medications?: Array<z.infer<typeof inpatientMedicationSchema>> | undefined; services: Array<z.infer<typeof inpatientServiceSchema>>
  surgeries: z.infer<typeof inpatientSurgerySchema>['executions']; locale: WorkspaceLocale
  write: ReturnType<typeof useInpatientWriteIntent>; loading: boolean; catalogError: Error | null; onReload(): void
  onSyncOrderSetInvestigations?: (draft: OrderSetDraft) => { added: number; removed: number }
}

/** 仅编排同次住院的单项开立；原 Command 独占临床校验、回执与审计。 */
export function InpatientOrderComposer(props: Props) {
  const { open, onOpenChange, session, admission, encounterVersion, diagnosed, medications = [], services, surgeries, locale, write, loading, catalogError, onReload, onSyncOrderSetInvestigations } = props
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en, messages = getWorkspaceMessages(locale), formId = useId()
  const drgEnabled = useModuleEnabled('drg-cn', session)
  const [loaded] = useState(() => {
    try {
      return { draft: readOrderDraft(session, admission), error: false }
    } catch { return { draft: emptyDraft(), error: true } }
  })
  const [draft, setDraft] = useState(loaded.draft), current = useRef(draft)
  const [storageError, setStorageError] = useState(loaded.error), [running, setRunning] = useState(false), busy = useRef(false)
  const mounted = useRef(true), latest = useRef(props); latest.current = props
  const lifecycle = useRef({ visible: props.active && open, revision: 0 })
  if (lifecycle.current.visible !== (props.active && open)) lifecycle.current = { visible: props.active && open, revision: lifecycle.current.revision + 1 }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => subscribeIssueDraftSettlement(orderDraftKey(session, admission), () => {
    try {
      const next = readOrderDraft(session, admission)
      current.current = next; setDraft(next); setStorageError(false)
    } catch { setStorageError(true) }
  }), [session, admission])
  const isCurrent = () => mounted.current && latest.current.active && latest.current.open && latest.current.admission.id === admission.id && latest.current.admission.status === 'admitted' && latest.current.admission.recordStatus !== 'archived'
  const [confirmClear, setConfirmClear] = useState(false), [notice, setNotice] = useState('')
  const [insertTarget, setInsertTarget] = useState<MedicationPackageInsertTarget | null>(null)
  useEffect(() => { if (!open) setInsertTarget(null) }, [open])
  const [readyEstimates, setReadyEstimates] = useState<Record<string, string | undefined>>({})
  const estimateReady = useCallback((id: string, fingerprint: string | undefined) => setReadyEstimates(previous => previous[id] === fingerprint ? previous : { ...previous, [id]: fingerprint }), [])
  const save = useCallback((next: OrderDraft) => {
    try {
      const valid = orderDraftSchema.parse(next)
      current.current = valid; setDraft(valid)
      saveOrderDraft(session, admission, valid); setStorageError(false)
      return true
    } catch { setStorageError(true); return false }
  }, [session, admission])
  const update = useCallback((id: string, patch: Partial<OrderDraftRow>) => save({ ...current.current, rows: current.current.rows.map(row => row.id === id ? { ...row, ...patch } : row) }), [save])
  const locked = write.blocked || running || storageError || admission.status !== 'admitted' || admission.recordStatus === 'archived' || draft.rows.some(row => row.attempt)
  const selected = draft.rows.filter(row => row.selected && !row.attempt)
  const problem = (row: OrderDraftRow) => {
    if (row.pick.kind === 'medication' && !diagnosed) return t('请先确认住院诊断', 'Confirm inpatient diagnoses first')
    if (row.duration === 'long' && row.frequencyCode === 'ONCE') return t('ONCE 仅允许用于临时医嘱', 'ONCE requires a temporary order')
    if (!orderSelection(row)) return t('请核对每次剂量、频次和给药途径', 'Check the dose, frequency and route')
    if (row.pick.kind === 'service' && !services.some(item => item.id === row.pick.item.id && item.version === row.pick.item.version)) return t('目录已变化，请移除后重新选择', 'Catalog changed; remove and select again')
    if (row.surgeryExecutionId && !surgeries.some(item => item.id === row.surgeryExecutionId)) return t('关联手术已变化，请重新核对', 'Review the linked procedure')
    if (drgEnabled && row.estimate && (row.estimate.stale || !row.estimate.fingerprint || readyEstimates[row.id] !== row.estimate.fingerprint)) return t('请完成费用预计或重新预计', 'Complete or refresh the charge estimate')
    return undefined
  }
  const add = (pick: InpatientOrderPick | null) => {
    if (!pick || locked) return
    if (current.current.rows.some(row => row.pick.kind === pick.kind && row.pick.item.id === pick.item.id)) { setNotice(t('该项目已在待开清单，请直接修改原行', 'This item is already in the draft list; edit that row')); return }
    if (current.current.rows.length >= orderBatchLimit) { setNotice(t(`最多保留 ${orderBatchLimit} 项，请先办理或移除项目`, `Keep at most ${orderBatchLimit} items; process or remove an item first`)); return }
    save({ ...current.current, rows: [...current.current.rows, { id: newIdempotencyKey(), pick, duration: 'long', selected: true,
      doseText: pick.kind === 'medication' ? pick.item.doses[0]?.doseText ?? '' : '',
      ...(pick.kind === 'medication' ? { routeCode: pick.item.defaultRouteCode } : {}),
      ...(pick.kind === 'medication' && pick.item.frequencyCodes[0] ? { frequencyCode: pick.item.frequencyCodes[0] } : {}) }] }); setNotice('')
  }
  const run = async (recover?: OrderDraftRow, overrideForRow?: { rowId: string; clinicalOverride: ClinicalOverrideInput }) => {
    if (busy.current || storageError || !isCurrent() || (overrideForRow !== undefined && locked) || (recover === undefined && overrideForRow === undefined && (locked || loading || catalogError || selected.length === 0 || selected.some(problem)))) return
    const revision = lifecycle.current.revision
    const currentView = () => isCurrent() && lifecycle.current.revision === revision
    busy.current = true; setRunning(true); setNotice('')
    try {
      for (const id of overrideForRow ? [overrideForRow.rowId] : recover ? [recover.id] : selected.map(row => row.id)) {
        if (!currentView()) break
        const row = current.current.rows.find(item => item.id === id)
        if (!row || (!recover && problem(row))) break
        const selection = orderSelection(row)
        if (!selection) break
        const attempt: OrderAttempt = row.attempt ?? { idempotencyKey: newIdempotencyKey(), input: { admissionId: admission.id, encounterVersion,
          duration: row.duration, selection, ...(row.surgeryExecutionId ? { surgeryExecutionId: row.surgeryExecutionId } : {}),
          ...(drgEnabled && row.estimate?.fingerprint ? { expectedDrgFingerprint: row.estimate.fingerprint } : {}),
          ...(overrideForRow?.rowId === row.id ? { clinicalOverride: overrideForRow.clinicalOverride } : {}) } }
        const beforeAttempt = current.current
        if (!update(row.id, { attempt, error: undefined })) {
          current.current = beforeAttempt; setDraft(beforeAttempt)
          break
        }
        try {
          await write.mutation.mutateAsync({ operation: 'inpatient.order.issue', ...attempt, isCurrent: currentView, ...(recover ? { recoverOriginal: true } : {}) })
          if (!currentView()) break
        } catch (cause) {
          if (!mounted.current || cause instanceof OriginalContinuationUnreadable
            || cause instanceof ApiClientError && cause.code === 'INPATIENT_INTENT_STORAGE_UNAVAILABLE') break
          const definite = cause instanceof InpatientCommandRejection
          const error = cause instanceof ApiClientError ? { status: cause.status, code: cause.code, ...(cause.reason === undefined ? {} : { reason: cause.reason }),
            ...(cause.clinicalQuality === undefined ? {} : { clinicalQuality: cause.clinicalQuality }),
            ...(cause.code === 'CATALOG_CONFLICT' || cause.code === 'CLINICAL_QUALITY_ALERT' || cause.code === 'CLINICAL_QUALITY_RED_LINE' ? { message: cause.message } : {}) } : { status: 0, code: '' }
          if (!definite) {
            update(row.id, { attempt, error })
            break
          }
        }
      }
    } finally { busy.current = false; if (mounted.current) setRunning(false) }
  }
  if (!open) return null
  return <>
    <Dialog open={open} pending={running} onOpenChange={next => { if (!busy.current) onOpenChange(next) }}>
      <DialogContent className="flex h-[min(800px,calc(100svh-2.5rem))] flex-col sm:max-w-5xl" showCloseButton={!running}>
        <DialogHeader><DialogTitle>{t('开立医嘱', 'Issue order')}</DialogTitle><DialogDescription>{t(`连续添加药品和护理治疗，逐条核对后集中开立；最多 ${orderBatchLimit} 项，关闭后保留。开立后仍须护士校对，不代表已经执行。`, `Add and review medications and nursing items, then issue together. Keep up to ${orderBatchLimit} drafts after closing. Nurse verification and actual execution remain separate.`)}</DialogDescription></DialogHeader>
        <OrderComposerLayout locale={locale} catalog={<InpatientOrderPicker id={`${formId}-item`} inline session={session} locale={locale} services={services} diagnosed={diagnosed} disabled={locked} picked={null} onOpenInsert={setInsertTarget} onPick={add} />}>
          <div className="flex min-w-0 flex-col gap-3">
            <OrderSetSelectorBar
              disabled={locked || loading || !!catalogError}
              itemKinds={['medication']}
              locale={locale}
              onApply={draft => {
                const ex = orderSetExcludedIds(draft, 'medication')
                const rows = current.current.rows.filter(r => r.attempt !== undefined || r.pick.kind !== 'medication' || !ex.has(r.pick.item.id))
                const removedCount = current.current.rows.length - rows.length
                let addedCount = 0
                let reviewCount = 0
                let changed = removedCount > 0
                for (const i of draft.items) {
                  const c = i.candidate
                  if (c?.kind !== 'medication' || !c.inpatient) continue
                  const rev = i.disposition === 'needs-review'
                  const idx = rows.findIndex(r => r.pick.kind === 'medication' && r.pick.item.id === c.catalogItemId)
                  if (idx !== -1) {
                    const cur = rows[idx]!
                    if (!cur.attempt && (rev && cur.selected || !cur.instructions && c.instructionsZh)) {
                      rows[idx] = { ...cur, ...(rev ? { selected: false } : {}), ...(!cur.instructions && c.instructionsZh ? { instructions: c.instructionsZh } : {}) }
                      changed = true
                    }
                    if (rev) reviewCount += 1
                    continue
                  }
                  const med = medications.find(m => m.id === c.catalogItemId)
                  if (!med || rows.length >= orderBatchLimit) continue
                  rows.push({ doseText: c.doseText, duration: c.inpatient.duration, frequencyCode: c.frequencyCode, routeCode: c.routeCode, ...(c.instructionsZh ? { instructions: c.instructionsZh } : {}), id: newIdempotencyKey(), pick: { item: med, kind: 'medication' }, selected: !rev })
                  if (rev) reviewCount += 1
                  addedCount += 1
                  changed = true
                }
                if (changed && !save({ ...current.current, rows })) {
                  return { addedCount: 0, error: t('待开清单无法保存或读取，已停止开立。', 'Pending orders could not be saved.'), reviewCount: 0 }
                }
                let synced = 0
                let syncedRm = 0
                try {
                  if (onSyncOrderSetInvestigations !== undefined) {
                    const inv = onSyncOrderSetInvestigations(draft)
                    synced = inv.added
                    syncedRm = inv.removed
                  }
                } catch { /* keep medication rows when investigation session storage is unavailable */ }
                return {
                  addedCount,
                  ...(synced > 0 ? { extraNote: t(`同时向「开立住院检查」待开清单加入 ${synced} 项`, `Also added ${synced} items to inpatient investigations`) } : {}),
                  removedCount: removedCount + syncedRm,
                  reviewCount,
                }
              }}
              target={{ admissionId: admission.id, scope: 'inpatient' }}
            />
            <p className="text-sm font-medium">{t(`待开 ${draft.rows.length} 项 · 已选 ${selected.length} 项`, `${draft.rows.length} draft items · ${selected.length} selected`)}</p>
            <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" disabled={locked} onClick={() => save({ ...current.current, rows: current.current.rows.map(row => !row.attempt && !problem(row) ? { ...row, selected: true } : row) })}>{t('全选本页可办理项目', 'Select eligible items on this page')}</Button><Button size="sm" variant="outline" disabled={locked} onClick={() => save({ ...current.current, rows: current.current.rows.map(row => ({ ...row, selected: false })) })}>{t('清空选择', 'Clear selection')}</Button><Button size="sm" variant="outline" disabled={running || draft.rows.some(row => row.attempt)} onClick={() => setConfirmClear(true)}>{t('清空待开清单', 'Discard drafts')}</Button></div>
            <p className="text-xs text-muted-foreground">{t(`完整已选清单：${selected.map(row => row.pick.item.display).join('、') || '未选择'}`, `All selected: ${selected.map(row => row.pick.item.display).join(', ') || 'None'}`)}</p>
            {draft.rows.map(row => {
              const dose = orderDose(row)
              const edit = (patch: Partial<OrderDraftRow>) => update(row.id, { ...patch, estimate: undefined, error: undefined })
              const medicationPick = row.pick.kind === 'medication' ? row.pick.item : undefined
              const catalogMedication = medicationPick ? medications.find(item => item.id === medicationPick.id) : undefined
              const medicationSpec = medicationPick
                ? formatMedicationSpec(
                    medicationPick.strength ?? catalogMedication?.strength,
                    medicationPick.packageDescription ?? catalogMedication?.packageDescription,
                  )
                : ''
              return <section key={row.id} aria-label={t(`待开：${row.pick.item.display}`, `Draft: ${row.pick.item.display}`)} className="flex min-w-0 flex-col gap-2 rounded-md border p-3">
                <div className="flex items-start gap-2"><Checkbox aria-label={t(`选择待开${row.pick.item.display}`, `Select draft ${row.pick.item.display}`)} checked={row.selected} disabled={locked} onCheckedChange={selected => update(row.id, { selected })} /><strong className="min-w-0 flex-1 text-sm wrap-anywhere">{row.pick.item.display}</strong>{medicationPick ? <MedicationInsertTriggerButton locale={locale} onOpen={() => setInsertTarget({ title: medicationPick.display, subtitle: medicationSpec || undefined, packageInsert: medicationPick.packageInsert ?? catalogMedication?.packageInsert })} /> : null}<Button size="sm" variant="ghost" disabled={locked} onClick={() => save({ ...current.current, rows: current.current.rows.filter(item => item.id !== row.id) })}>{t('移除项目', 'Remove item')}</Button></div>
                {row.pick.kind === 'medication' ? (
                  <p className="break-words text-xs text-muted-foreground" data-order-check-summary="">
                    {[
                      medicationSpec || undefined,
                      row.duration === 'long' ? t('长期', 'Long') : t('临时', 'Temporary'),
                      row.doseText ? `${t('每次 ', 'Per dose ')}${row.doseText}` : t('剂量待填', 'Dose pending'),
                      row.frequencyCode ? inpatientFrequencyLabel(row.frequencyCode, locale, false) : t('频次待选', 'Frequency pending'),
                      row.routeCode ? formatMedicationRoute(row.routeCode, locale) : t('给药途径待选', 'Route pending'),
                      dose && 'quantity' in dose ? `${dose.quantity} ${row.pick.item.unit}` : undefined,
                    ].filter(Boolean).join(' · ')}
                  </p>
                ) : null}
                <Field><FieldLabel>{t('医嘱时效', 'Order duration')}</FieldLabel><ToggleGroup aria-label={t('医嘱时效', 'Order duration')} disabled={locked} value={[row.duration]} variant="outline" onValueChange={values => { if (values[0] === 'long' || values[0] === 'temporary') edit({ duration: values[0], ...(values[0] === 'long' && row.frequencyCode === 'ONCE' ? { frequencyCode: row.pick.kind === 'medication' ? row.pick.item.frequencyCodes.find(code => code !== 'ONCE') : undefined } : {}) }) }}><ToggleGroupItem value="long">{t('长期', 'Long')}</ToggleGroupItem><ToggleGroupItem value="temporary">{t('临时', 'Temporary')}</ToggleGroupItem></ToggleGroup></Field>
                {row.pick.kind === 'medication' ? <>
                  <Field><FieldLabel htmlFor={`${formId}-${row.id}-dose`}>{t('每次剂量', 'Dose per execution')}</FieldLabel><Input id={`${formId}-${row.id}-dose`} disabled={locked} value={row.doseText} maxLength={120} aria-invalid={dose !== undefined && 'reason' in dose} onChange={event => edit({ doseText: event.currentTarget.value })} />{dose && 'quantity' in dose ? <span className="text-xs text-muted-foreground">= {dose.quantity} {row.pick.item.unit}</span> : <p className="text-xs text-destructive">{dose && 'reason' in dose ? doseError(dose.reason, locale) : ''}</p>}</Field>
                  <Field><FieldLabel htmlFor={`${formId}-${row.id}-frequency`}>{t('医嘱频次', 'Order frequency')}</FieldLabel><WorkspaceSelect id={`${formId}-${row.id}-frequency`} disabled={locked} value={row.frequencyCode ?? null} items={row.pick.item.frequencyCodes.map(code => ({ value: code, disabled: row.duration === 'long' && code === 'ONCE', label: inpatientFrequencyLabel(code, locale) }))} onValueChange={value => edit({ frequencyCode: value ?? undefined })} /></Field>
                  <Field><FieldLabel htmlFor={`${formId}-${row.id}-route`}>{t('给药途径', 'Administration route')}</FieldLabel><WorkspaceSelect id={`${formId}-${row.id}-route`} disabled={locked} value={row.routeCode ?? null} items={row.pick.item.allowedRouteCodes.map(code => ({ value: code, label: formatMedicationRoute(code, locale) }))} onValueChange={value => { const parsed = medicationRouteSchema.safeParse(value); update(row.id, { routeCode: parsed.success ? parsed.data : undefined, error: undefined }) }} /></Field>
                  <Field><FieldLabel htmlFor={`${formId}-${row.id}-inst`}>{t('给药说明', 'Instructions')}</FieldLabel><Input id={`${formId}-${row.id}-inst`} disabled={locked} value={row.instructions ?? ''} maxLength={240} onChange={event => edit({ instructions: event.currentTarget.value || undefined })} /></Field>
                </> : <p className="text-xs text-muted-foreground">{t('每次 1 次 · 频次不适用', 'One per execution · frequency not applicable')}</p>}
                <Field><FieldLabel htmlFor={`${formId}-${row.id}-surgery`}>{t('术后医嘱关联手术', 'Postoperative procedure')}</FieldLabel><WorkspaceSelect id={`${formId}-${row.id}-surgery`} disabled={locked || !surgeries.length} value={row.surgeryExecutionId ?? ''} items={[{ value: '', label: t('不关联（普通医嘱）', 'None (regular order)') }, ...surgeries.map(item => ({ value: item.id, label: `${item.actualProcedure.coding.code} · ${item.actualProcedure.coding.display}` }))]} onValueChange={value => edit({ surgeryExecutionId: value || undefined })} /></Field>
                {drgEnabled ? <Button size="sm" variant="outline" disabled={locked || !orderSelection(row)} onClick={() => update(row.id, { estimate: row.estimate ? undefined : { generation: newIdempotencyKey(), stale: false } })}>{row.estimate ? t('收起费用预计', 'Hide estimate') : t('费用预计', 'Estimate charges')}</Button> : null}
                {drgEnabled && row.estimate ? <InpatientOrderRowEstimate row={row} session={session} admissionId={admission.id} locale={locale} enabled={!locked && props.active} onUpdate={update} onReady={estimateReady} /> : null}
                {problem(row) ? <p className="text-xs text-destructive">{problem(row)}</p> : null}
                {row.error && typeof row.error !== 'string' && row.error.clinicalQuality !== undefined && !row.attempt ? (
                  <ClinicalQualityBanner
                    check={row.error.clinicalQuality}
                    code={row.error.code}
                    locale={locale}
                    onSubmitOverride={override => { void run(undefined, { rowId: row.id, clinicalOverride: override }) }}
                    pending={locked || Boolean(problem(row))}
                  />
                ) : row.error ? <p role="alert" className="text-xs text-destructive">{typeof row.error === 'string' && locale === 'zh-CN' ? row.error : <>
                  {locale === 'en-US' && row.pick.kind === 'medication' && typeof row.error !== 'string' && row.error.code === 'CATALOG_CONFLICT' && !row.error.reason
                    ? 'The medication could not be ordered. Check the indication, allergy information, dose and current catalog.'
                    : getBatchFailureMessage(typeof row.error === 'string' ? undefined : row.error, locale)} · {row.attempt
                    ? t('结果待确认，请恢复原操作', 'Result unconfirmed; recover the original operation')
                    : t('请核对信息后重试', 'Review before retrying')}
                </>}</p> : null}
                {row.attempt ? <Button size="sm" data-agent-confirm={t(`恢复原开立：${row.pick.item.display}`, `Recover original order: ${row.pick.item.display}`)} disabled={running} onClick={() => void run(row)}>{t(`恢复原开立：${row.pick.item.display}`, `Recover original order: ${row.pick.item.display}`)}</Button> : null}
              </section>
            })}
            {draft.rows.length === 0 ? <p className="text-sm text-muted-foreground">{t('暂无待开医嘱，请从目录连续添加', 'No draft orders; add items from the catalog')}</p> : null}
            {draft.successes.length > 0 ? <div role="status" className="text-sm"><p>{t(`已成功开立 ${draft.successes.length} 项`, `${draft.successes.length} items issued successfully`)}</p>{draft.successes.map(result => <p key={result.id}>{result.display} · {t('待护士校对', 'Awaiting nurse verification')}</p>)}</div> : null}
          </div>
        </OrderComposerLayout>
        {loading || catalogError ? <Alert><AlertDescription>{loading ? t('正在读取护理目录', 'Loading nursing catalog') : getWorkspaceErrorMessage(catalogError!, messages)}<Button size="sm" variant="outline" onClick={onReload}>{t('重试加载', 'Retry loading')}</Button></AlertDescription></Alert> : null}
        {storageError || notice ? <Alert variant="destructive"><AlertDescription>{storageError ? t('待开清单无法保存或读取，已停止开立。请确认后清空待开清单再试。', 'Draft storage unavailable; ordering stopped. Confirm discarding drafts to retry.') : notice}</AlertDescription></Alert> : null}
        <OrderComposerFooter hint={running ? t('正在逐项开立，请稍候…', 'Issuing each item…') : write.blocked ? t('请先恢复原住院操作', 'Recover the original inpatient operation first') : selected.some(problem) ? t('还差：请修正所选医嘱的问题', 'Complete: fix the selected orders') : t(`本次仅开立所选 ${selected.length} 项，成功后仍待护士校对`, `Issue only ${selected.length} selected items; nurse verification follows`)}>
          <DialogClose render={<Button variant="outline" />}>{t('关闭', 'Close')}</DialogClose><Button data-agent-confirm={t('开立所选住院医嘱', 'Issue selected inpatient orders')} disabled={locked || loading || !!catalogError || selected.length === 0 || selected.some(problem)} onClick={() => void run()}>{t(`开立所选医嘱（${selected.length}）`, `Issue selected orders (${selected.length})`)}</Button>
        </OrderComposerFooter>
        <MedicationPackageInsertSheet locale={locale} onClose={() => setInsertTarget(null)} target={insertTarget} />
      </DialogContent>
    </Dialog>
    <AlertDialog pending={false} open={confirmClear} onOpenChange={setConfirmClear}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t('丢弃全部未提交待开清单？', 'Discard all unsubmitted drafts?')}</AlertDialogTitle><AlertDialogDescription>{t('将删除本次住院未提交的医嘱输入，已开立医嘱不受影响。', 'Discard unsubmitted order inputs for this admission. Issued orders remain.')}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t('保留待开清单', 'Keep drafts')}</AlertDialogCancel><AlertDialogAction onClick={() => { save(emptyDraft()); setConfirmClear(false) }}>{t('确认清空', 'Confirm discard')}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </>
}

function doseError(reason: string, locale: WorkspaceLocale) {
  const messages: Record<string, [string, string]> = {
    'invalid-dose': ['请填写有效的每次剂量和单位', 'Enter a valid dose and unit'],
    'missing-conversion': ['缺少该剂量单位的明确换算关系，可按制剂单位填写', 'No confirmed conversion; use preparation units'],
    'unit-mismatch': ['本次剂量单位与已声明的换算不匹配', 'Dose unit does not match the declared conversion'],
    'fractional-quantity': ['本次用量无法换算为完整制剂数量', 'Dose does not convert to whole preparation units'],
    'dose-limit': ['本次用量超过已声明的每次上限', 'Dose exceeds the declared per-execution limit'],
  }
  return messages[reason]?.[locale === 'zh-CN' ? 0 : 1]
}
