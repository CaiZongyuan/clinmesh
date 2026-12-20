import { useCallback, useState } from 'react'
import type { z } from 'zod'
import { formatMedicationRoute } from '@clinmesh/core/medication-safety'
import { inpatientFrequencyLabel } from '../../shell/inpatient-labels.ts'
import { resolveInpatientDose } from '@clinmesh/core/inpatient-dose'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { inpatientMedicationOrderSchema } from '@clinmesh/contracts/inpatient-clinical'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import type { inpatientMedicationSchema, inpatientServiceSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { applyInpatientOrderSet, InpatientChangesetBoundary, InpatientDraftFields, inpatientGroupEdit, useInpatientChangeset } from '../clinical-proposal/index.ts'
import { InpatientOrderPicker, type InpatientOrderPick } from './inpatient-order-picker.tsx'
import { OrderComposerFooter, OrderComposerLayout } from '../../shell/order-composer-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { InpatientOrderRowEstimate } from './inpatient-order-row-estimate.tsx'
import { orderSelection, type OrderDraftRow } from './inpatient-order-drafts.ts'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import { OrderSetSelectorBar } from './order-set-selector.tsx'
import { MedicationInsertTriggerButton, MedicationPackageInsertSheet, type MedicationPackageInsertTarget } from './medication-package-insert-sheet.tsx'

type Props = {
  open: boolean; onOpenChange(open: boolean): void; active: boolean; session: SessionContext; admission: InpatientAdmission
  diagnosed: boolean; medications?: Array<z.infer<typeof inpatientMedicationSchema>> | undefined; services: Array<z.infer<typeof inpatientServiceSchema>>
  surgeries: z.infer<typeof inpatientSurgerySchema>['executions']; locale: WorkspaceLocale
  write: ReturnType<typeof useInpatientWriteIntent>; loading: boolean; catalogError: Error | null; onReload(): void
  defaultSurgeryExecutionId?: string | undefined
}

export function InpatientOrderComposer(props: Props) {
  return <InpatientChangesetBoundary admission={props.admission} session={props.session}><OrderComposer {...props} /></InpatientChangesetBoundary>
}

function OrderComposer({ open, onOpenChange, session, admission, diagnosed, medications = [], services, surgeries, locale, write, loading, catalogError, onReload: onReloadCatalog, defaultSurgeryExecutionId }: Props) {
  const controller = useInpatientChangeset(), [error, setError] = useState(''), [insert, setInsert] = useState<MedicationPackageInsertTarget | null>(null)
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const disabled = write.blocked || admission.status !== 'admitted' || admission.recordStatus === 'archived' || controller?.changeset?.status === 'executing' || controller?.signMutation.isPending === true || controller?.recoverMutation.isPending === true || controller?.changesetQuery.isError === true || controller?.changesetQuery.isPending === true
  const add = async (pick: InpatientOrderPick | null) => {
    if (!pick || !controller || disabled || controller.hasPendingEditFailure) return
    const item = pick.item
    const doseText = pick.kind === 'medication' ? pick.item.doses[0]?.doseText : undefined
    const dose = pick.kind === 'medication' && doseText ? resolveInpatientDose({ unit: pick.item.unit, doses: pick.item.doses, ...(pick.item.doseBasis ? { doseBasis: pick.item.doseBasis } : {}), ...(pick.item.maxDoseQuantity !== undefined ? { maxDoseQuantity: pick.item.maxDoseQuantity } : {}) }, doseText) : undefined
    const values = { ...(pick.kind === 'medication'
      ? { kind: pick.kind, duration: 'long', catalogItemId: item.id, catalogVersion: item.version, doseText, doseQuantity: dose && 'quantity' in dose ? dose.quantity : undefined, frequencyCode: pick.item.frequencyCodes[0], routeCode: pick.item.defaultRouteCode }
      : { kind: pick.kind, duration: 'temporary', catalogItemId: item.id, catalogVersion: item.version, doseQuantity: 1 }), ...(defaultSurgeryExecutionId && surgeries.some(surgery => surgery.id === defaultSurgeryExecutionId) ? { surgeryExecutionId: defaultSurgeryExecutionId } : {}) }
    try { await controller.enqueueEdit([inpatientGroupEdit({ groupId: crypto.randomUUID(), groupKind: 'inpatient-order', orderAction: 'issue' }, values)]); setError('') }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
  }
  if (!open) return null
  return <Dialog open={open} pending={controller?.editMutation.isPending ?? false} onOpenChange={onOpenChange}>
    <DialogContent className="flex h-[min(800px,calc(100svh-2.5rem))] flex-col sm:max-w-5xl">
      <DialogHeader><DialogTitle>{t('开立医嘱', 'Issue order')}</DialogTitle></DialogHeader>
      <OrderComposerLayout locale={locale} catalog={<InpatientOrderPicker agentResponsibility id={`order-${admission.id}`} inline session={session} locale={locale} services={services} diagnosed={diagnosed} disabled={disabled || controller?.hasPendingEditFailure === true} selectionPending={controller?.editMutation.isPending === true} picked={null} onOpenInsert={setInsert} onPick={pick => { void add(pick) }} />}>
        <div className="flex flex-col gap-3"><OrderSetSelectorBar draftDestination="changeset" disabled={disabled || controller?.hasPendingEditFailure === true} itemKinds={['medication', 'service']} locale={locale} target={{ scope: 'inpatient', admissionId: admission.id, ...(defaultSurgeryExecutionId ? { surgeryExecutionId: defaultSurgeryExecutionId } : {}) }} onApply={async (draft, options) => controller ? applyInpatientOrderSet(controller, draft, { surgeryExecutionId: defaultSurgeryExecutionId, reviewedKeys: options?.reviewedKeys }) : { addedCount: 0, reviewCount: 0 }} />
        <InpatientOrderDrafts session={session} medications={medications} services={services} surgeries={surgeries} locale={locale} disabled={disabled} surgeryExecutionId={defaultSurgeryExecutionId} /></div>
      </OrderComposerLayout>
      {error || catalogError ? <Alert variant="destructive"><AlertDescription>{error || catalogError?.message}<Button variant="outline" onClick={onReloadCatalog}>{t('重试加载', 'Retry loading')}</Button></AlertDescription></Alert> : null}
      {loading ? <p role="status">{t('正在读取目录', 'Loading catalog')}</p> : null}
      <OrderComposerFooter><DialogClose render={<Button variant="outline" />}>{t('完成选择', 'Done')}</DialogClose></OrderComposerFooter>
      <MedicationPackageInsertSheet locale={locale} target={insert} onClose={() => setInsert(null)} />
    </DialogContent>
  </Dialog>
}

export function InpatientOrderDrafts({ session, medications, services, surgeries, locale, disabled = false, surgeryExecutionId }: { session: SessionContext; medications: readonly z.infer<typeof inpatientMedicationSchema>[]; services: readonly z.infer<typeof inpatientServiceSchema>[]; surgeries: z.infer<typeof inpatientSurgerySchema>['executions']; locale: WorkspaceLocale; disabled?: boolean; surgeryExecutionId?: string | undefined }) {
  const controller = useInpatientChangeset(), [insert, setInsert] = useState<MedicationPackageInsertTarget | null>(null), t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const [reviews, setReviews] = useState<Record<string, { estimate: NonNullable<OrderDraftRow['estimate']>; rev: number | null }>>({})
  const drgEnabled = useModuleEnabled('drg-cn', session)
  const estimateReady = useCallback(() => {}, [])
  const toggleEstimate = async (groupId: string) => {
    if (reviews[groupId]) {
      setReviews(current => { const next = { ...current }; delete next[groupId]; return next })
      return
    }
    const generation = crypto.randomUUID()
    setReviews(current => ({ ...current, [groupId]: { estimate: { generation, stale: false }, rev: null } }))
    let rev: number | null = null
    try {
      const saved = await controller?.flushPendingEdits()
      if (saved?.groups.some(group => group.groupId === groupId && group.status === 'draft')) rev = saved.rev
    } catch {}
    setReviews(current => {
      const review = current[groupId]
      if (review?.estimate.generation !== generation) return current
      const next = { ...current }
      if (rev === null) delete next[groupId]
      else next[groupId] = { ...review, rev }
      return next
    })
  }
  const groups = controller?.changeset?.groups.filter(group => group.groupKind === 'inpatient-order' && group.orderAction === 'issue' && group.status === 'draft' && (!surgeryExecutionId || group.payload.surgeryExecutionId === surgeryExecutionId)) ?? []
  if (!groups.length) return null
  return <section aria-label={t('待签批医嘱', 'Pending inpatient orders')} className="flex flex-col gap-3">{groups.map(group => {
    const proposed = (field: string) => group.payload[field] ?? group.agentDrafts.findLast(draft => draft.fieldPath === `inpatientOrder.${field}`)?.value
    const medication = medications.find(item => item.id === proposed('catalogItemId'))
    const item = medication ?? services.find(item => item.id === proposed('catalogItemId'))
    const isMedication = proposed('kind') === 'medication' || group.agentDrafts.some(draft => draft.fieldPath.endsWith('.doseText'))
    const frequency = inpatientMedicationOrderSchema.shape.frequencyCode.safeParse(proposed('frequencyCode'))
    const route = medicationRouteSchema.safeParse(proposed('routeCode'))
    const review = reviews[group.groupId]
    const row: OrderDraftRow | undefined = item ? { id: group.groupId, selected: true, pick: medication ? { kind: 'medication', item: medication } : { kind: 'service', item: services.find(service => service.id === item.id)! }, duration: group.payload.duration === 'long' ? 'long' : 'temporary', doseText: typeof group.payload.doseText === 'string' ? group.payload.doseText : '', ...(frequency.success ? { frequencyCode: frequency.data } : {}), ...(route.success ? { routeCode: route.data } : {}), ...(typeof group.payload.doseQuantity === 'number' ? { serviceQuantity: group.payload.doseQuantity } : {}), ...(review ? { estimate: review.estimate } : {}) } : undefined
    const agentOnly = group.agentDrafts.length > 0 && Object.keys(group.payload).length === 0
    return <section key={group.groupId} aria-label={t(`待签批：${item?.display ?? '医嘱'}`, `Pending: ${item?.display ?? 'order'}`)} data-changeset-row-mode={agentOnly ? 'agent' : 'adopted'} data-changeset-group-id={group.groupId} className={`rounded-md border p-3${agentOnly ? ' border-l-2 border-l-info bg-info/8' : ''}`}>
      <div className="flex items-center justify-between gap-2"><h4 className="text-sm font-medium">{item?.display ?? t('医嘱', 'Order')}</h4>{medication ? <MedicationInsertTriggerButton locale={locale} onOpen={() => setInsert({ title: medication.display, packageInsert: medication.packageInsert })} /> : null}</div>
      {isMedication ? <p data-order-check-summary className="text-xs text-muted-foreground">{[item && 'strength' in item ? item.strength : undefined, proposed('doseText'), frequency.success ? inpatientFrequencyLabel(frequency.data, locale) : undefined, route.success ? formatMedicationRoute(route.data, locale) : undefined].filter(Boolean).join(' · ')}</p> : null}
      <InpatientDraftFields group={group} locale={locale} disabled={disabled} transformEdit={(key, value) => {
        if (key === 'doseText' && typeof value === 'string' && medication) {
          const dose = resolveInpatientDose({ unit: medication.unit, doses: medication.doses, ...(medication.doseBasis ? { doseBasis: medication.doseBasis } : {}), ...(medication.maxDoseQuantity !== undefined ? { maxDoseQuantity: medication.maxDoseQuantity } : {}) }, value)
          return { doseText: value, doseQuantity: dose && 'quantity' in dose ? dose.quantity : undefined }
        }
        return { [key]: value }
      }} fields={[
        { key: 'duration', label: t('医嘱时效', 'Order duration'), presentation: 'toggle', options: [{ value: 'long', label: t('长期', 'Long') }, { value: 'temporary', label: t('临时', 'Temporary') }] },
        ...(isMedication ? [
          { key: 'doseText', label: t('每次剂量', 'Dose per execution') },
          { key: 'frequencyCode', label: t('医嘱频次', 'Order frequency'), options: (medication?.frequencyCodes ?? inpatientMedicationOrderSchema.shape.frequencyCode.options).map(code => ({ value: code, label: inpatientFrequencyLabel(code, locale) })) },
          { key: 'routeCode', label: t('给药途径', 'Administration route'), options: (medication?.allowedRouteCodes ?? []).map(code => ({ value: code, label: formatMedicationRoute(code, locale) })) },
        ] : [{ key: 'doseQuantity', label: t('每次数量', 'Quantity per execution'), type: 'number' as const }]),
        { key: 'reason', label: isMedication ? t('给药说明', 'Instructions') : t('医嘱说明', 'Order note') },
        ...(surgeries.length > 0 ? [{ key: 'surgeryExecutionId', label: t('术后医嘱关联手术', 'Postoperative procedure'), options: [{ value: '', label: t('不关联', 'None') }, ...surgeries.map(surgery => ({ value: surgery.id, label: surgery.actualProcedure.coding.display }))] }] : []),
      ]} />
      {drgEnabled && row && orderSelection(row) ? <Button size="sm" variant="outline" disabled={disabled} onClick={() => { void toggleEstimate(group.groupId) }}>{review ? t('收起费用预计', 'Hide estimate') : t('费用预计', 'Estimate charges')}</Button> : null}
      {drgEnabled && row?.estimate && review?.rev != null && (controller?.changeset?.rev ?? 0) >= review.rev ? <InpatientOrderRowEstimate row={row} session={session} admissionId={controller?.changeset?.subjectId ?? ''} locale={locale} enabled={!disabled} onReady={estimateReady} onUpdate={(id, patch) => {
        if (!patch.estimate) return false
        setReviews(current => current[id] ? { ...current, [id]: { ...current[id], estimate: patch.estimate! } } : current)
        return true
      }} /> : null}
    </section>
  })}<MedicationPackageInsertSheet locale={locale} target={insert} onClose={() => setInsert(null)} /></section>
}
