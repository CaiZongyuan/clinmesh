import { useEffect, useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { z } from 'zod'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientInvestigationCatalogSchema } from '@clinmesh/contracts/inpatient-investigations'
import type { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { formatPreopOrderPolicy } from '@clinmesh/core/inpatient-surgery-consent'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { apiGet, getOrderSetDrafts } from '../../shell/api-client.ts'
import { OrderComposerFooter } from '../../shell/order-composer-layout.tsx'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import { applyInpatientOrderSet, InpatientChangesetBoundary, useInpatientChangeset } from '../clinical-proposal/index.ts'
import { InpatientOrderComposer, InpatientOrderDrafts } from '../pharmacy/index.ts'
import { InpatientInvestigationComposer, InpatientInvestigationDrafts } from '../diagnostics/index.ts'

type SurgeryExecution = z.infer<typeof inpatientSurgerySchema>['executions'][number]
export interface InpatientPostopComposerProps {
  open: boolean
  onOpenChange(open: boolean): void
  active: boolean
  session: SessionContext
  admission: InpatientAdmission
  surgeries: readonly SurgeryExecution[]
  initialSurgeryExecutionId?: string | undefined
  locale: WorkspaceLocale
  write: ReturnType<typeof useInpatientWriteIntent>
}

export function InpatientPostopComposer(props: InpatientPostopComposerProps): React.JSX.Element | null {
  return <InpatientChangesetBoundary admission={props.admission} session={props.session}><PostopComposer {...props} /></InpatientChangesetBoundary>
}

function PostopComposer({ open, onOpenChange, active, session, admission, surgeries, initialSurgeryExecutionId, locale, write }: InpatientPostopComposerProps) {
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const controller = useInpatientChangeset(), scope = ['inpatient', session.actor.workspaceId, session.actor.epoch, session.actor.practitionerRoleId]
  const [selectedSurgeryId, setSelectedSurgeryId] = useState(initialSurgeryExecutionId ?? surgeries.at(-1)?.id ?? '')
  const [selected, setSelected] = useState<Record<string, boolean>>({}), [error, setError] = useState('')
  const [orderOpen, setOrderOpen] = useState(false), [investigationOpen, setInvestigationOpen] = useState(false)
  const surgerySelectId = useId()
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) setSelectedSurgeryId(initialSurgeryExecutionId && surgeries.some(surgery => surgery.id === initialSurgeryExecutionId) ? initialSurgeryExecutionId : surgeries.at(-1)?.id ?? '')
    wasOpen.current = open
  }, [initialSurgeryExecutionId, open, surgeries])
  const surgeryId = surgeries.some(surgery => surgery.id === selectedSurgeryId) ? selectedSurgeryId : surgeries.at(-1)?.id ?? ''
  const clinical = useQuery({ queryKey: [...scope, admission.id, 'clinical'], enabled: open && active, queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/clinical`, inpatientFullClinicalSchema, signal) })
  const catalog = useQuery({ queryKey: [...scope, 'clinical-catalog'], enabled: open && active, queryFn: ({ signal }) => apiGet('/api/his/v1/inpatient/clinical-catalog', inpatientFullCatalogSchema, signal) })
  const investigations = useQuery({ queryKey: ['inpatient', session.user.id, session.actor, 'investigation-catalog'], enabled: open && active, queryFn: ({ signal }) => apiGet('/api/his/v1/inpatient/investigation-catalog', inpatientInvestigationCatalogSchema, signal) })
  const bundle = useQuery({ queryKey: [...scope, admission.id, 'order-set-drafts', 'postop', surgeryId], enabled: open && active && surgeryId.length > 0, staleTime: 0,
    queryFn: ({ signal }) => getOrderSetDrafts({ scope: 'inpatient', admissionId: admission.id, surgeryExecutionId: surgeryId }, undefined, signal) })
  const draft = bundle.data?.drafts[0], policy = bundle.data?.target.scope === 'inpatient' ? bundle.data.target.preopOrderPolicy : undefined
  const busy = controller?.editMutation.isPending === true
  const disabled = write.blocked || !controller || controller.changesetQuery.isPending || controller.changesetQuery.isError || controller.changeset?.status === 'executing' || controller.signMutation.isPending || controller.recoverMutation.isPending || admission.status !== 'admitted' || admission.recordStatus === 'archived' || !surgeryId
  const selectedKey = (key: string) => `${surgeryId}:${draft?.fingerprint ?? ''}:${key}`
  const checked = (item: NonNullable<typeof draft>['items'][number]) => item.disposition === 'ready' && (selected[selectedKey(item.key)] ?? true)
  const apply = async (reviewedKey?: string) => {
    if (!draft || !controller || disabled) return
    try { await applyInpatientOrderSet(controller, draft, { surgeryExecutionId: surgeryId, selectedKeys: draft.items.filter(checked).map(item => item.key), ...(reviewedKey ? { reviewedKeys: [reviewedKey] } : {}) }); setError('') }
    catch (error) { setError(getWorkspaceErrorMessage(error instanceof Error ? error : new Error(), getWorkspaceMessages(locale))) }
  }
  if (!open || !active) return null
  const loadError = catalog.error ?? investigations.error ?? bundle.error
  return <>
    <Dialog open={open} pending={busy} onOpenChange={onOpenChange}><DialogContent className="flex h-[min(800px,calc(100svh-2.5rem))] flex-col sm:max-w-5xl">
      <DialogHeader><DialogTitle>{t('术后医嘱重整', 'Postoperative orders')}</DialogTitle></DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <WorkspaceSelect id={surgerySelectId} ariaLabel={t('目标手术', 'Target surgery')} value={surgeryId || null} items={surgeries.map(surgery => ({ value: surgery.id, label: `${surgery.actualProcedure.coding.display} · ${formatShanghaiMinute(surgery.performedAt)}` }))} onValueChange={value => { if (value) setSelectedSurgeryId(value) }} />
        {policy ? <Badge variant="outline">{formatPreopOrderPolicy(policy, locale)}</Badge> : null}
        <div className="flex flex-wrap items-center gap-2"><Button variant="outline" disabled={bundle.isFetching || busy} onClick={() => { void bundle.refetch() }}>{t('重新预筛术后组套', 'Refresh postoperative screening')}</Button>
          <Button variant="outline" disabled={disabled || busy || controller?.hasPendingEditFailure || !catalog.isSuccess} onClick={() => setOrderOpen(true)}>{t('添加医嘱', 'Add order')}</Button>
          <Button variant="outline" disabled={disabled || busy || controller?.hasPendingEditFailure || !investigations.isSuccess} onClick={() => setInvestigationOpen(true)}>{t('添加术后复查', 'Add postoperative investigation')}</Button>
        </div>
        {draft ? <section data-agent-single-track="true" aria-label={t('术后组套预筛', 'Postoperative screening')} className="flex flex-col gap-2"><h3 className="text-sm font-medium">{locale === 'zh-CN' ? draft.template.titleZh : draft.template.titleEn}</h3>
          {draft.items.map(item => <article key={item.key} className="flex flex-col gap-1 border-b py-2 text-sm"><label className="flex items-center gap-2"><Checkbox aria-label={t(`选择术后建议：${item.titleZh}`, `Select postoperative suggestion: ${item.titleZh}`)} checked={checked(item)} disabled={disabled || busy || !item.candidate || item.disposition !== 'ready'} onCheckedChange={value => setSelected(current => ({ ...current, [selectedKey(item.key)]: value }))} /><span>{item.titleZh}</span>
            {item.disposition === 'ready' ? null : <Badge variant={item.disposition === 'skipped' ? 'outline' : 'warning'}>{item.disposition === 'skipped' ? t('术前已在用，跳过', 'Already active; skipped') : item.disposition === 'excluded' ? t('按禁忌剔除', 'Excluded') : item.disposition === 'needs-review' ? t('待核实', 'Needs verification') : t('暂不可开立', 'Unavailable')}</Badge>}
          </label>{item.reasons.length > 0 ? <p className="text-xs text-muted-foreground">{item.reasons.map(reason => reason.messageZh).join(' · ')}</p> : null}{item.disposition === 'needs-review' && item.candidate ? <Button data-agent-confirm aria-label={t(`核实后加入：${item.titleZh}`, `Add after verification: ${item.titleZh}`)} variant="outline" size="sm" disabled={disabled || busy} onClick={() => { void apply(item.key) }}>{t('核实后加入', 'Add after verification')}</Button> : null}</article>)}
          <Button data-agent-confirm disabled={disabled || busy || controller?.hasPendingEditFailure || bundle.isFetching || !draft.items.some(checked)} onClick={() => { void apply() }}>{t('加入所选术后待签批内容', 'Add selected postoperative changes')}</Button>
        </section> : null}
        {!orderOpen && !investigationOpen ? <><InpatientOrderDrafts session={session} medications={catalog.data?.medications ?? []} services={catalog.data?.services ?? []} surgeries={[...surgeries]} locale={locale} disabled={disabled} surgeryExecutionId={surgeryId} />
          <InpatientInvestigationDrafts items={investigations.data?.items ?? []} surgeries={surgeries} locale={locale} disabled={disabled} surgeryExecutionId={surgeryId} /></> : null}
        {loadError || error ? <Alert variant="destructive"><AlertDescription>{error || (loadError ? getWorkspaceErrorMessage(loadError, getWorkspaceMessages(locale)) : '')}</AlertDescription></Alert> : null}
      </div>
      <OrderComposerFooter><DialogClose render={<Button variant="outline" />}>{t('完成选择', 'Done')}</DialogClose></OrderComposerFooter>
    </DialogContent></Dialog>
    <InpatientOrderComposer open={orderOpen} onOpenChange={setOrderOpen} active={active} session={session} admission={admission} diagnosed={(clinical.data?.diagnosis.entries.length ?? 0) > 0} medications={catalog.data?.medications ?? []} services={catalog.data?.services ?? []} surgeries={[...surgeries]} locale={locale} write={write} loading={catalog.isPending} catalogError={catalog.error} onReload={() => { void catalog.refetch() }} defaultSurgeryExecutionId={surgeryId} />
    <InpatientInvestigationComposer open={investigationOpen} onOpenChange={setInvestigationOpen} admissionId={admission.id} items={investigations.data?.items ?? []} surgeries={surgeries} locale={locale} disabled={disabled} loading={investigations.isPending} error={investigations.error ? getWorkspaceErrorMessage(investigations.error, getWorkspaceMessages(locale)) : undefined} onReload={() => { void investigations.refetch() }} defaultSurgeryExecutionId={surgeryId} />
  </>
}
