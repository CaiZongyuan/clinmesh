import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientStage } from '@clinmesh/contracts/agent'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { useQuery } from '@tanstack/react-query'
import { apiGet } from '../../shell/api-client.ts'
import { inpatientScopeKey } from '../../shell/inpatient-scope.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { cn } from '@clinmesh/ui/lib/utils'
import { Button } from '@clinmesh/ui/components/button'
import { Skeleton } from '@clinmesh/ui/components/skeleton'

type OrderState = { id: string; state: string }
type ExecutionState = { id: string; status: string }
type SurgeryRequestState = {
  id: string
  status: string
  plannedProcedure: { coding: { display: string } }
  adHocPci?: { status: string; procedure: { coding: { display: string } } } | undefined
  preopCheck?: unknown
  consentConfirmation?: unknown
}

export type DoctorReminderTone = 'crit' | 'warn' | 'info'
export type DoctorReminder = { key: string; tone: DoctorReminderTone; text: string; summary: string; stage?: 'orders' | 'surgery' }

/** 医生站右栏提醒聚合：只汇总平台既有事实（欠费、术前准备缺口、待校对与待执行医嘱），不生成建议。 */
export function aggregateDoctorReminders(input: {
  outstandingFen: InpatientAdmission['outstandingFen']
  orders?: readonly OrderState[] | undefined
  executions?: readonly ExecutionState[] | undefined
  surgeryRequests?: readonly SurgeryRequestState[] | undefined
  locale: WorkspaceLocale
}): DoctorReminder[] {
  const zh = input.locale === 'zh-CN', t = (cn: string, en: string) => zh ? cn : en
  const reminders: DoctorReminder[] = []
  if (input.outstandingFen === null) reminders.push({ key: 'funding-pending', tone: 'warn', summary: t('资金待收费员确认', 'Funds await cashier confirmation'), text: t(
    '资金或医保结果待收费员确认，请先核对原记录。', 'Funding or insurance is pending; ask the cashier to verify the original records.') })
  else if (input.outstandingFen === undefined) reminders.push({ key: 'funding-unavailable', tone: 'info', summary: t('待收摘要暂不可用', 'Balance summary unavailable'), text: t(
    '当前待收摘要暂不可用，请刷新后核对。', 'The current balance summary is unavailable; refresh to verify.') })
  else if (input.outstandingFen > 0) {
    reminders.push({ key: 'arrears', tone: 'crit', summary: t(`需补交 ${formatFen(input.outstandingFen, input.locale)}`, `Amount due ${formatFen(input.outstandingFen, input.locale)}`), text: t(
      `当前需补交 ${formatFen(input.outstandingFen, input.locale)}，请与收费员核对补缴。`,
      `Outstanding balance ${formatFen(input.outstandingFen, input.locale)}; check with the cashier.`) })
  }
  for (const request of input.surgeryRequests ?? []) {
    if (request.status === 'standby-pci') {
      if (request.adHocPci?.status === 'converted') {
        reminders.push({ key: `surgery-${request.id}`, tone: 'warn', stage: 'surgery', summary: t('同台转 PCI 待实施', 'Ad-hoc PCI pending'),
          text: `${request.adHocPci.procedure.coding.display}：${t('已免二次术前核对与知情同意，待实施同台 PCI', 'Consent & preop waived; ready for Ad-hoc PCI')}` })
      } else {
        reminders.push({ key: `surgery-${request.id}`, tone: 'warn', stage: 'surgery', summary: t('冠脉造影待同台决策', 'Standby PCI decision'),
          text: `${request.plannedProcedure.coding.display}：${t('造影已完成，请决定是否同台转行 PCI 或结束本台手术', 'Angiography completed; decide whether to convert to PCI or close surgery')}` })
      }
      continue
    }
    if (!['requested', 'ready'].includes(request.status)) continue
    const missing = [request.preopCheck === null || request.preopCheck === undefined ? t('等病区护士完成术前核对', 'waiting for ward nurse preoperative checks') : null,
      request.consentConfirmation === null || request.consentConfirmation === undefined ? t('等住院医生确认手术知情同意书已签', 'waiting for the inpatient doctor to confirm signed surgical consent') : null]
      .filter((item): item is string => item !== null)
    if (missing.length === 0) continue
    reminders.push({ key: `surgery-${request.id}`, tone: 'warn', stage: 'surgery', summary: t(`术前准备 ${missing.length} 项`, `${missing.length} preparation checks`),
      text: `${request.plannedProcedure.coding.display}：${missing.join(t(' · ', ' · '))}` })
  }
  const signed = (input.orders ?? []).filter(order => order.state === 'signed').length
  if (signed > 0) reminders.push({ key: 'orders-signed', tone: 'info', stage: 'orders', summary: t(`待校对医嘱 ${signed} 条`, `${signed} orders awaiting verification`),
    text: t(`等病区护士校对 ${signed} 条医嘱。`, `Waiting for the ward nurse to verify ${signed} order(s).`) })
  const open = (input.executions ?? []).filter(execution => ['pending', 'dispensed'].includes(execution.status)).length
  if (open > 0) reminders.push({ key: 'executions-open', tone: 'info', stage: 'orders', summary: t(`待执行 ${open} 次`, `${open} scheduled executions pending`),
    text: t(`等病区护士按计划办理 ${open} 次执行；需要发药的药品先由药师发药。`, `Waiting for the ward nurse to complete ${open} scheduled execution(s); medication must first be dispensed by the pharmacist.`) })
  return reminders
}

const toneClassName: Record<DoctorReminderTone, string> = {
  crit: 'border-destructive/50 bg-destructive/10 text-destructive hover:bg-destructive/15',
  warn: 'border-warning/50 bg-warning/10 text-warning hover:bg-warning/15',
  info: 'border-border bg-background text-foreground hover:bg-muted',
}

/** 住院医生站头部临床提醒：聚合既有待办事实并支持点击直达对应诊疗环节，不生成虚构建议。 */
export function InpatientDoctorReminders({ admission, admissions, session, locale, activeStage, onOpenStage }: {
  admission: InpatientAdmission
  admissions: readonly InpatientAdmission[]
  session: SessionContext
  locale: WorkspaceLocale
  activeStage?: InpatientStage
  onOpenStage?: (stage: InpatientStage) => void
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN', t = (cn: string, en: string) => zh ? cn : en
  const scope = inpatientScopeKey(session)
  const careOpen = admission.recordStatus !== 'archived'
  const clinical = useQuery({ queryKey: [...scope, admission.id, 'clinical'], enabled: careOpen,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/clinical`, inpatientFullClinicalSchema, signal) })
  const surgeries = useQuery({ queryKey: [...scope, admission.id, 'surgeries'], enabled: careOpen,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/surgeries`, inpatientSurgerySchema, signal) })
  const item = admissions.find(entry => entry.id === admission.id) ?? admission
  const loading = clinical.isPending || surgeries.isPending
  const failed = clinical.error !== null || surgeries.error !== null
  const reminders = aggregateDoctorReminders({ outstandingFen: item.outstandingFen,
    orders: careOpen ? clinical.data?.orders : undefined, executions: careOpen ? clinical.data?.executions : undefined,
    surgeryRequests: careOpen ? surgeries.data?.requests : undefined, locale })
    .filter(reminder => onOpenStage !== undefined || activeStage === undefined || reminder.stage !== activeStage)
  // 临床提醒是患者头部的一行事实；没有提醒时不占行，已归档患者由头部状态徽标统一表达只读。
  if ((!careOpen || (!loading && !failed)) && reminders.length === 0) return null
  return <section aria-label={t('临床提醒', 'Clinical reminders')} data-inpatient-doctor-reminders className="clinmesh-inpatient-reminders">
    {reminders.map(reminder => {
      const targetStage = reminder.stage ?? (reminder.key === 'arrears' ? 'fees' : undefined)
      if (onOpenStage && targetStage) {
        return (
          <Button
            key={reminder.key}
            aria-label={reminder.text}
            className={cn('h-6 gap-1 rounded-md px-2 text-xs', toneClassName[reminder.tone])}
            size="xs"
            title={reminder.text}
            type="button"
            variant="outline"
            onClick={() => onOpenStage(targetStage)}
          >
            <span>{reminder.summary}</span>
          </Button>
        )
      }
      return <span key={reminder.key} title={reminder.text} aria-label={reminder.text} className={cn('rounded-md border px-2 py-0.5', toneClassName[reminder.tone])}>{reminder.summary}</span>
    })}
    {careOpen && loading ? <Skeleton className="h-6 w-40" /> : null}
    {careOpen && !loading && failed ? <span role="alert" className="inline-flex flex-wrap items-center gap-2">{t('临床提醒读取失败，请重试。', 'Clinical reminders failed to load. Try again.')}<Button size="sm" variant="outline" onClick={() => { void clinical.refetch(); void surgeries.refetch() }}>{t('重试临床提醒', 'Retry clinical reminders')}</Button></span> : null}
  </section>
}
