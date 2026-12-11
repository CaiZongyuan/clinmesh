import { formatMedicationRoute } from '@clinmesh/core/medication-safety'
import { Badge } from '@clinmesh/ui/components/badge'
import { InpatientItemRow } from '../../shell/inpatient-layout.tsx'
import { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { InpatientStopDraft, InpatientUnmatchedStopDrafts, InpatientOrderComposer, InpatientOrderDrafts } from '../pharmacy/index.ts'
import { InpatientChangesetBoundary, InpatientDownstreamReturns } from '../clinical-proposal/index.ts'
import { InpatientPostopComposer } from './inpatient-postop-composer.tsx'
import { InpatientChargeList } from '../billing-drg/index.ts'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import type { z } from 'zod'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@clinmesh/ui/components/dialog'
import { useQuery } from '@tanstack/react-query'
import { PlusIcon } from 'lucide-react'
import { useState } from 'react'
import { ApiClientError, apiGet, getWorkspaceClock, workspaceClockQueryKey } from '../../shell/api-client.ts'
import { pollUnlessModuleDisabled } from '../../shell/module-availability.ts'
import { InpatientDiagnosisEditor } from './inpatient-diagnosis-editor.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { InpatientPrimaryAction } from '../../shell/inpatient-workspace-actions.tsx'
import { WorkspaceActionBar } from '../../shell/workspace-card-layout.tsx'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { inpatientAdmissionConditionLabel, inpatientFrequencyLabel } from '../../shell/inpatient-labels.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import { buildInpatientClinicalScoreRevision, InpatientVitalsAndScoresDisclosure } from '../cds/index.ts'
import { InpatientGuidelineTopicsPanel } from '../cds/index.ts'
import { InpatientVerification } from '../pharmacy/index.ts'
import { InpatientStopOrders } from '../pharmacy/index.ts'
import { InpatientExecutionBatch } from '../pharmacy/index.ts'

type Write = ReturnType<typeof useInpatientWriteIntent>

const inlineQualityOps = new Set([
  'inpatient.order.issue', 'inpatient.surgery.request', 'inpatient.surgery.convert-to-pci', 'inpatient.pci-selection.confirm',
  'inpatient.discharge.issue', 'inpatient.record.submit',
])

/** 就地处理的医嘱目录拒绝或事中临床质控拦截；全局提示不再重复弹出。 */
export function isHandledInpatientRejection(mutation: Write['mutation']): boolean {
  const error = mutation.error, op = mutation.variables?.operation
  if (!(error instanceof ApiClientError) || !op) return false
  return (op === 'inpatient.order.issue' && error.code === 'CATALOG_CONFLICT')
    || (error.clinicalQuality !== undefined && inlineQualityOps.has(op))
}

export function InpatientClinical(props: Parameters<typeof InpatientClinicalContent>[0]): React.JSX.Element {
  return <InpatientChangesetBoundary admission={props.admission} session={props.session}><InpatientClinicalContent {...props} /></InpatientChangesetBoundary>
}

function InpatientClinicalContent({ admission, investigations, session, locale, write, view = 'orders', active = true }: { view?: 'orders' | 'fees'; active?: boolean; admission: InpatientAdmission; investigations?: z.infer<typeof inpatientInvestigationsSchema> | undefined; session: SessionContext; locale: WorkspaceLocale; write: Write }): React.JSX.Element {
  const zh = locale === 'zh-CN', t = (cn: string, en: string) => zh ? cn : en
  const doctor = session.actor.roleCode === 'inpatient-doctor', nurse = session.actor.roleCode === 'ward-nurse'
  const scope = ['inpatient',session.actor.workspaceId,session.actor.epoch,session.actor.practitionerRoleId]
  const messages = getWorkspaceMessages(locale)
  const [composing, setComposing] = useState(false)
  const [postopComposing, setPostopComposing] = useState(false)
  const [editingDiagnosis, setEditingDiagnosis] = useState(false)
  const [guidelineOpen, setGuidelineOpen] = useState(false)
  const [scoresOpen, setScoresOpen] = useState(false)
  const pollScoresInputs = scoresOpen && active && view === 'orders' && admission.recordStatus !== 'archived'
  const clinical = useQuery({
    queryKey: [...scope, admission.id, 'clinical'],
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/clinical`, inpatientFullClinicalSchema, signal),
    refetchInterval: pollUnlessModuleDisabled(pollScoresInputs, 3_000),
    refetchIntervalInBackground: false,
  })
  const clock = useQuery({ queryKey: workspaceClockQueryKey, enabled: nurse,
    queryFn: ({ signal }) => getWorkspaceClock(signal), retry: false })
  const catalog = useQuery({ queryKey: [...scope,'clinical-catalog'], enabled: (doctor || nurse) && view === 'orders', queryFn: ({signal}) => apiGet('/api/his/v1/inpatient/clinical-catalog',inpatientFullCatalogSchema,signal) })
  const surgery = useQuery({
    queryKey: [...scope, admission.id, 'surgeries'],
    enabled: (doctor || (nurse && scoresOpen)) && view === 'orders',
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/surgeries`, inpatientSurgerySchema, signal),
    refetchInterval: pollUnlessModuleDisabled(pollScoresInputs, 3_000),
    refetchIntervalInBackground: false,
  })
  const investigationsQuery = useQuery({
    queryKey: [...scope, admission.id, 'investigations'],
    enabled: (doctor || nurse) && pollScoresInputs,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/investigations`, inpatientInvestigationsSchema, signal),
    refetchInterval: pollUnlessModuleDisabled(pollScoresInputs, 3_000),
    refetchIntervalInBackground: false,
  })
  const effectiveInvestigations = investigationsQuery.data ?? investigations
  const data = clinical.data, blocked = write.blocked || admission.status !== 'admitted'
  const canWrite = admission.careTeamAccess?.handoffReadonly !== true && admission.careTeamAccess?.canWrite !== false
  const diagnosed = (data?.diagnosis.entries.length ?? 0) > 0
  const error=clinical.error ?? catalog.error
  const diagnosisBlocked = write.blocked || !canWrite || admission.recordStatus === 'archived' || admission.status === 'registered'
  const renderOrderRow = (order: NonNullable<typeof data>['orders'][number], selection: React.ReactNode) => {
    const orderExecutions = data!.executions.filter(execution => execution.orderId === order.id)
    const completedExecutions = orderExecutions.filter(execution => execution.status === 'completed').length
    const verifiedLabel = nurse && order.kind === 'medication' && orderExecutions.length > 0 && orderExecutions.every(e => e.status === 'pending')
      ? t('已校对 · 等药师发药', 'Verified · awaiting pharmacist')
      : t('已校对', 'Verified')
    return <InpatientItemRow key={order.id} title={order.display} badge={<Badge variant="outline">{order.duration==='long'?t('长期','Long'):t('临时','Temporary')}</Badge>}
    metadata={<>{order.kind === 'medication' ? <><span>{t('每次 ','Per dose ')}{order.doseText}{order.doseText.replace(/\s/g, '') === `${order.doseQuantity}${order.unit}` ? null : `（${order.doseQuantity}${order.unit}）`}</span><span>{inpatientFrequencyLabel(order.frequencyCode, locale)} · {formatMedicationRoute(order.routeCode, locale)}{order.instructions ? ` · ${order.instructions}` : ''}</span></> : <span>{t('每次 ','Per execution ')}{order.doseQuantity}{order.unit}</span>}{orderExecutions.length > 0 ? <span className="tabular-nums">{t(`已执行 ${completedExecutions}/${orderExecutions.length} 次`, `Executed ${completedExecutions}/${orderExecutions.length}`)}</span> : null}{order.surgeryExecutionId ? <span>{t('术后医嘱 · ','Postoperative order · ')}{surgery.data?.executions.find(item=>item.id===order.surgeryExecutionId)?.actualProcedure.coding.display ?? t('已关联手术', 'Linked procedure')}</span> : null}</>}
    complete={order.state === 'stopped' || order.state === 'completed'} actions={<>{selection}<Badge variant="outline">{doctor && order.state === 'signed' ? t('已开立', 'Issued') : {signed:t('待校对','Awaiting verification'),verified:verifiedLabel,'stop-requested':t('待停嘱核对','Stop requested'),stopped:t('已停止','Stopped'),completed:t('已结束','Finished'),returned:t('已退回','Returned')}[order.state]}</Badge>
      {doctor && orderExecutions.length > 0 ? <Dialog key={`${scope.join(':')}:${admission.id}:${order.id}`}>
        <DialogTrigger render={<Button variant="outline" size="sm" />}>{t(`执行记录 (${orderExecutions.length})`, `Execution records (${orderExecutions.length})`)}</DialogTrigger>
        <DialogContent className="sm:max-w-[640px]">
          <DialogHeader><DialogTitle>{order.display} · {t(`执行记录 (${orderExecutions.length})`, `Execution records (${orderExecutions.length})`)}</DialogTitle><DialogDescription>{t('每次 ', 'Per execution ')}{order.doseQuantity}{order.unit} · {inpatientFrequencyLabel(order.frequencyCode, locale)}{order.kind === 'medication' ? ` · ${formatMedicationRoute(order.routeCode, locale)}` : ''}</DialogDescription></DialogHeader>
          <div className="min-h-0 overflow-y-auto p-4">
            {orderExecutions.length === 0 ? <p className="text-sm text-muted-foreground">{t('暂无执行记录', 'No execution records')}</p> : orderExecutions.map(execution => <InpatientItemRow key={execution.id} title={formatShanghaiMinute(execution.scheduledFor).slice(5)} complete={execution.status === 'completed'} metadata={<span>{order.doseQuantity}{order.unit}</span>} badge={<Badge variant="outline">{{pending:t('待执行','Pending'),dispensed:t('已发药','Dispensed'),completed:t('已完成','Completed'),cancelled:t('已取消','Cancelled')}[execution.status]}</Badge>} />)}
          </div>
          <DialogFooter><DialogClose render={<Button variant="outline" />}>{t('关闭', 'Close')}</DialogClose></DialogFooter>
        </DialogContent>
      </Dialog> : null}
    </>} />
  }
  if (view === 'fees') return <>{error ? <Alert variant="destructive"><AlertDescription>{getWorkspaceErrorMessage(error,messages)}</AlertDescription></Alert> : null}{data ? <InpatientChargeList data={{ admissionId: admission.id, financialStatus: admission.financialStatus, charges: data.charges, chargesFen: data.chargesFen }} locale={locale} /> : null}</>
  return <section aria-label={t('住院诊疗','Inpatient care')} className="flex flex-col gap-4">
    {error ? <Alert variant="destructive"><AlertDescription>{t('诊断医嘱读取失败：', 'Care records failed to load: ')}{getWorkspaceErrorMessage(error,messages)}<Button variant="outline" size="sm" onClick={() => { void clinical.refetch(); void catalog.refetch() }}>{t('重试诊疗记录', 'Retry care records')}</Button></AlertDescription></Alert> : null}
    {clinical.isPending ? <Skeleton className="h-24 w-full" /> : null}
    {data && !nurse ? <section aria-label={t('住院诊断摘要', 'Inpatient diagnosis summary')} className="clinmesh-inpatient-summary">
      <div className="clinmesh-inpatient-section-heading"><h3>{t('住院诊断', 'Inpatient diagnosis')}</h3>{doctor && canWrite ? <Button variant="ghost" size="sm" disabled={diagnosisBlocked} aria-haspopup="dialog" onClick={() => setEditingDiagnosis(true)}>{diagnosed ? null : <PlusIcon data-icon="inline-start" />}{diagnosed ? t('修改诊断', 'Edit diagnoses') : t('添加诊断', 'Add diagnosis')}</Button> : null}</div>
      {!diagnosed ? <p className="text-sm text-muted-foreground">{t('尚未确认。先从国家临床版 2022 选定主诊断和入院病情，才能开立药品医嘱。', 'Not confirmed. Select a primary diagnosis and condition on admission from the national clinical edition 2022 before ordering medications.')}</p> : null}
      {data.diagnosis.entries.map(entry => <div key={entry.conditionId} className="clinmesh-inpatient-diagnosis-line"><Badge variant={entry.role === 'primary' ? 'default' : 'outline'}>{entry.role === 'primary' ? t('主诊断', 'Primary') : t('次诊断', 'Secondary')}</Badge><span className="font-medium">{entry.coding.display}</span><span className="text-xs text-muted-foreground tabular-nums">{entry.coding.code}</span><span className="text-sm text-muted-foreground">{t('入院病情：', 'On admission: ')}{inpatientAdmissionConditionLabel(entry.admissionCondition, locale)}</span>{entry.note ? <span className="text-sm text-muted-foreground">{entry.note}</span> : null}</div>)}
      {doctor && canWrite ? <InpatientDiagnosisEditor key={data.admissionId} data={data} session={session} locale={locale} blocked={diagnosisBlocked} write={write} open={editingDiagnosis} onOpenChange={setEditingDiagnosis} /> : null}
    </section> : null}
    {doctor ? <InpatientDownstreamReturns locale={locale} kind="orders" readOnly={!canWrite || admission.status !== 'admitted'} /> : null}
    {nurse && canWrite && data ? <InpatientVerification key={`${session.user.id}:${scope.join(':')}:${admission.id}`} admission={admission} session={session} locale={locale} orders={data.orders} loading={clinical.isFetching || clinical.isError} blocked={blocked || admission.recordStatus === 'archived'} active={active} write={write} refresh={async () => { const result = await clinical.refetch(); return result.isSuccess ? result.data.orders : undefined }} /> : null}
    {data ? (doctor ? <section aria-label={t('住院医嘱', 'Inpatient orders')} className="flex flex-col gap-2">{data.orders.map(order => renderOrderRow(order, canWrite ? <InpatientStopDraft order={order} locale={locale} disabled={blocked && admission.status !== 'discharge-pending' || !active} /> : null))}</section> : canWrite ? <InpatientStopOrders key={`stop:${session.user.id}:${scope.join(':')}:${admission.id}`} admission={admission} session={session} locale={locale} data={data} loading={clinical.isFetching || clinical.isError} active={active} write={write} refresh={async () => { const result = await clinical.refetch(); return result.isSuccess ? result.data : undefined }} renderOrder={renderOrderRow} /> : <div className="flex flex-col gap-2">{data.orders.map(order => renderOrderRow(order, null))}</div>) : null}
    {doctor && canWrite && data ? <InpatientUnmatchedStopDrafts orders={data.orders} locale={locale} disabled={write.blocked || !active} /> : null}
    {doctor && canWrite && !composing && !postopComposing ? <InpatientOrderDrafts session={session} medications={catalog.data?.medications ?? []} services={catalog.data?.services ?? []} surgeries={surgery.data?.executions ?? []} locale={locale} disabled={admission.status !== 'admitted' || !active} /> : null}
    {data ? <InpatientVitalsAndScoresDisclosure key={`vitals:${admission.id}`} active={active} admissionId={admission.id} archived={admission.recordStatus === 'archived'} canVerifyFacts={doctor} canEdit={canWrite && (doctor || nurse) && !write.blocked && admission.recordStatus !== 'archived' && (admission.status === 'admitted' || admission.status === 'discharge-pending')} clinicalRevision={buildInpatientClinicalScoreRevision({ chargesCount: data.charges.length, diagnosisRevision: data.diagnosis.revision, executions: data.executions, investigations: effectiveInvestigations, orders: data.orders, surgeries: surgery.data })} encounterVersion={data.encounterVersion} latestVitalSigns={data.latestVitalSigns} locale={locale} onScoresOpenChange={setScoresOpen} riskAssessment={data.riskAssessment} scope={scope} write={write} /> : null}
    {data && !nurse ? <details className="clinmesh-inpatient-disclosure" onToggle={event => { const open = event.currentTarget.open; setGuidelineOpen(open) }}><summary>{t('循证指南专题与参考意见', 'Clinical guideline topics & advice')}</summary><div className="pt-2"><InpatientGuidelineTopicsPanel key={`topic-advice:${admission.id}`} admission={admission} session={session} locale={locale} active={active && guidelineOpen} /></div></details> : null}
    {!doctor && data && data.executions.length > 0 ? <details open className="clinmesh-inpatient-disclosure"><summary>{t('执行记录', 'Execution records')} <span className="tabular-nums">{data.executions.length}</span></summary><div>
    {data?.executions.map(execution=>{
      const order=data.orders.find(order=>order.id===execution.orderId)!
      const due = clock.data !== undefined && Date.parse(execution.scheduledFor) <= Date.parse(clock.data.now)
      const availableAt = new Date(execution.scheduledFor).toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false })
      return <InpatientItemRow key={execution.id} title={order.display} complete={execution.status === 'completed'} badge={<Badge variant="outline">{{pending:t('待执行','Pending'),dispensed:t('已发药','Dispensed'),completed:t('已完成','Completed'),cancelled:t('已取消','Cancelled')}[execution.status]}</Badge>} metadata={<span>{formatShanghaiMinute(execution.scheduledFor).slice(5)} · {order.doseQuantity}{order.unit}{order.kind === 'medication' ? ` · ${formatMedicationRoute(order.routeCode, locale)}` : ''}</span>} actions={<>
        {nurse && execution.status === 'dispensed' && !due ? <p role="status">{clock.data ? t(`${availableAt} 后可给药`, `Medication can be administered after ${availableAt}`) : t('正在核对给药时间', 'Checking administration time')}</p> : null}
      </>} />
    })}</div></details> : null}
    {nurse && canWrite && data ? <section aria-label={t('实际执行与 PRN', 'Actual executions and PRN')} className="flex flex-wrap gap-2">{(['administer', 'complete', 'request-prn'] as const).map(action => <InpatientExecutionBatch key={`${action}:${session.user.id}:${scope.join(':')}:${admission.id}`} action={action} admission={admission} session={session} locale={locale} data={data} virtualTime={clock.data?.now} active={active} loading={clinical.isFetching || clock.isFetching} loadFailed={clinical.isError || clock.isError} write={write} refresh={async () => {
      const [records, refreshedClock] = await Promise.all([clinical.refetch(), clock.refetch()])
      return records.isSuccess && refreshedClock.isSuccess ? { data: records.data, virtualTime: refreshedClock.data.now } : undefined
    }} />)}</section> : null}
    {doctor && canWrite ? <section aria-label={t('开立医嘱', 'Issue order')}>
      <InpatientPrimaryAction stage="orders" priority={-10}><WorkspaceActionBar
        action={<div className="flex flex-wrap items-center gap-2">
          {(surgery.data?.executions.length ?? 0) > 0 ? (
            <Button aria-haspopup="dialog" variant="outline" disabled={admission.status !== 'admitted' || admission.recordStatus === 'archived'} onClick={() => setPostopComposing(true)}>
              {t('开立术后医嘱', 'Issue postoperative orders')}
            </Button>
          ) : null}
          <Button aria-haspopup="dialog" disabled={admission.status !== 'admitted' || admission.recordStatus === 'archived'} onClick={() => setComposing(true)}>{t('开立医嘱', 'Issue order')}</Button>
        </div>} /></InpatientPrimaryAction>
      {data ? <InpatientOrderComposer key={`${session.user.id}:${scope.join(':')}:${admission.id}`} open={composing && active} onOpenChange={setComposing} active={active} session={session} admission={admission} diagnosed={diagnosed}
        medications={catalog.data?.medications ?? []} services={catalog.data?.services ?? []} surgeries={surgery.data?.executions ?? []} locale={locale} write={write} loading={catalog.isPending} catalogError={catalog.error} onReload={() => void catalog.refetch()} /> : null}
      {data && (surgery.data?.executions.length ?? 0) > 0 ? (
        <InpatientPostopComposer
          open={postopComposing && active}
          onOpenChange={setPostopComposing}
          active={active}
          session={session}
          admission={admission}
          surgeries={surgery.data?.executions ?? []}
          locale={locale}
          write={write}
        />
      ) : null}
    </section> : null}
  </section>
}
