import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDownIcon, ChevronUpIcon, HistoryIcon } from 'lucide-react'
import type { z } from 'zod'
import { doctorInpatientHistoryRecordSchema } from '@clinmesh/contracts/doctor-history'
import type { DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { getDoctorCaseHistory, getDoctorCaseHistoryDetail } from '../../shell/api-client.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { captureEditableFocusSnapshot, type FocusRestoreSnapshot } from './source-window.tsx'

const Documents = lazyWorkspace(() => import('./external-documents.tsx'), 'overlay')

export function doctorHistoryRegionLabel(locale: WorkspaceLocale): string {
  return locale === 'zh-CN'
    ? '本院既往诊疗（门诊与已出院住院）'
    : 'Previous care at this hospital (outpatient and discharged inpatient)'
}

export function DocumentEntry({ caseId, scope, zh, patientId, count, canWrite }: { patientId: string; count: number; canWrite: boolean; caseId: string; scope: string; zh: boolean }) {
  const [open, setOpen] = useState(false)
  const [restoreTarget, setRestoreTarget] = useState<FocusRestoreSnapshot | undefined>(undefined)
  return <>
    {count > 0 && <Button
      variant="outline"
      size="sm"
      aria-label={zh ? '外院资料' : 'External documents'}
      onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
      onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
      onClick={() => setOpen(true)}
    >{zh ? `外院资料 · ${count} 份` : `External documents · ${count}`}</Button>}
    {open && <Documents {...{ caseId, scope, zh, patientId, canWrite, restoreTarget }} close={() => { setOpen(false); setRestoreTarget(undefined) }} />}
  </>
}

export function InpatientHistorySummary({ record, locale }: { record: z.infer<typeof doctorInpatientHistoryRecordSchema>; locale: WorkspaceLocale }) {
  const zh = locale === 'zh-CN'
  return <div className="flex min-w-0 flex-col gap-3 text-sm">
    <p className="tabular-nums">{zh ? '入院' : 'Admitted'}：{formatClinicalDateTime(record.admittedAt, locale)} · {zh ? '出院' : 'Discharged'}：{formatClinicalDateTime(record.dischargedAt, locale)}</p>
    <section><h5 className="font-medium">{zh ? '正式住院诊断' : 'Confirmed inpatient diagnoses'}</h5>
      {record.diagnoses.length === 0 ? <p className="text-muted-foreground">{zh ? '未记录' : 'Not recorded'}</p> : <ul className="space-y-0.5">{record.diagnoses.map((item, index) => <li key={index}>{item.role === 'primary' ? (zh ? '主诊断' : 'Primary') : (zh ? '次诊断' : 'Secondary')} · {item.display}（{item.code}）{item.note ? ` · ${item.note}` : ''}</li>)}</ul>}</section>
    <section><h5 className="font-medium">{zh ? '已完成手术与冠脉造影' : 'Completed procedures and angiography'}</h5>
      {record.procedures.length === 0 ? <p className="text-muted-foreground">{zh ? '未记录' : 'Not recorded'}</p> : <ul className="space-y-0.5">{record.procedures.map((item, index) => <li key={index}>{formatClinicalDateTime(item.performedAt, locale)} · {item.display}{item.conclusion ? ` · ${item.conclusion}` : ''}</li>)}</ul>}</section>
    <section><h5 className="font-medium">{zh ? '住院有效药物医嘱' : 'Valid inpatient medication orders'}</h5>
      {record.medications.length === 0 ? <p className="text-muted-foreground">{zh ? '未记录' : 'Not recorded'}</p> : <ul className="space-y-0.5">{record.medications.map((item, index) => <li key={index}>{item.display} · {item.doseText} · {formatMedicationFrequency(item.frequencyCode, locale)} · {formatMedicationRoute(item.routeCode, locale)} · {zh ? ({ signed: '已下达', verified: '已核对', 'stop-requested': '待停嘱核对', stopped: '已停用', completed: '已完成' }[item.state] ?? item.state) : item.state}</li>)}</ul>}</section>
    <section><h5 className="font-medium">{zh ? '已签发检验检查结论' : 'Issued investigation reports'}</h5>
      {record.reports.length === 0 ? <p className="text-muted-foreground">{zh ? '未记录' : 'Not recorded'}</p> : record.reports.map((item, index) => <div className="mt-2" key={index}><p className="font-medium">{item.title}{item.issuedAt ? ` · ${formatClinicalDateTime(item.issuedAt, locale)}` : ''}</p><p className="whitespace-pre-wrap">{item.conclusion}</p><ul>{item.findings.map((finding, i) => <li key={i}>{finding}</li>)}</ul></div>)}</section>
  </div>
}

function OutpatientHistorySummary({ record, locale }: { record: DoctorCompletedCaseDetail; locale: WorkspaceLocale }) {
  const messages = getWorkspaceMessages(locale)
  return <div className="flex min-w-0 flex-col gap-3 text-sm">
    <p className="tabular-nums">{messages.completedAt}：{formatClinicalDateTime(record.completedAt, locale)}</p>
    {record.diagnosis === undefined ? null : <section>
      <h5 className="font-medium">{locale === 'zh-CN' ? '门诊已确认诊断' : 'Confirmed outpatient diagnoses'}</h5>
      <ul className="space-y-0.5">{record.diagnosis.entries.map(item => <li key={item.conditionId}>{item.display}（{item.code}）{item.note ? ` · ${item.note}` : ''}</li>)}</ul>
    </section>}
    {record.clinicalDocuments.map(document => {
      const { content } = document
      const facts: Array<[string, string | undefined]> = 'plan' in content
        ? [[messages.assessment, content.assessment], [messages.clinicalPlan, content.plan]]
        : [
            [messages.chiefComplaint, content.chiefComplaint],
            [messages.historyOfPresentIllness, content.historyOfPresentIllness],
            [messages.priorMedicalHistory, content.priorMedicalHistory],
            [messages.familyHistory, content.familyHistory],
            [messages.allergyHistory, content.allergyHistory],
            [messages.menstrualHistory, content.menstrualHistory],
            [messages.obstetricHistory, content.obstetricHistory],
            [messages.physicalExamination, content.physicalExamination],
            [messages.auxiliaryExamination, content.auxiliaryExamination],
            [messages.assessment, content.assessment],
            [messages.disposition, content.disposition],
            [messages.followUp, content.followUp],
          ]
      return <section className="flex min-w-0 flex-col gap-2" key={document.compositionId}>
        <h5 className="font-medium tabular-nums">{messages.signedAt} · {formatClinicalDateTime(document.signedAt, locale)}</h5>
        <dl className="flex flex-col gap-2">{facts.map(([label, value]) => value === undefined ? null : <div key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="whitespace-pre-wrap break-words">{value || messages.clinicalHistoryNotRecorded}</dd>
        </div>)}</dl>
      </section>
    })}
    {record.clinicalDocuments.length === 0 ? <p className="text-muted-foreground">{messages.noSignedClinicalDocuments}</p> : null}
  </div>
}

/** 仅在展开后挂载，确保未展开时不发起 `/history` 请求。 */
export function DoctorHistoryContent({ caseId, scope, locale }: { caseId: string; scope: string; locale: WorkspaceLocale }) {
  const zh = locale === 'zh-CN'
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<string>()
  const history = useQuery({
    queryKey: ['doctor-patient-history', scope, caseId, page],
    queryFn: ({ signal }) => getDoctorCaseHistory(caseId, page, signal),
  })
  const detail = useQuery({
    queryKey: ['doctor-patient-history-detail', scope, caseId, selected],
    enabled: selected !== undefined,
    queryFn: ({ signal }) => getDoctorCaseHistoryDetail(caseId, selected!, signal),
  })

  return (
    <div className="flex max-h-96 min-w-0 flex-col gap-3 overflow-auto px-3 py-2.5 text-sm">
      {history.isPending ? (
        <p className="text-xs text-muted-foreground" role="status">{zh ? '正在读取病史…' : 'Loading history…'}</p>
      ) : history.isError ? (
        <p className="text-xs text-destructive" role="alert">{zh ? '病史读取失败，请重新展开重试。' : 'History could not be loaded. Reopen to retry.'}</p>
      ) : (
        <>
          {history.data.total === 0 ? (
            <p className="text-xs text-muted-foreground">{zh ? '暂无本院完诊或已出院记录' : 'No completed outpatient or discharged inpatient records'}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {history.data.items.map(item => {
                const isSelected = selected === item.entryId
                return (
                  <li key={item.entryId}>
                    <Button
                      variant="ghost"
                      size="sm"
                      className={cn(
                        'h-auto min-h-7 w-full justify-start rounded-md px-2 py-1 text-left text-[13px] font-normal whitespace-normal tabular-nums',
                        isSelected && 'bg-info/10 font-medium text-foreground hover:bg-info/15',
                      )}
                      onClick={() => setSelected(item.entryId)}
                    >
                      {formatClinicalDateTime(item.clinicalDate, locale)} · {item.title}
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
          {history.data.total > 10 ? (
            <div className="flex items-center gap-2 text-xs">
              <Button size="xs" variant="outline" disabled={page === 1} onClick={() => { setPage(value => value - 1); setSelected(undefined) }}>{zh ? '上一页' : 'Previous'}</Button>
              <span className="tabular-nums text-muted-foreground">{page}</span>
              <Button size="xs" variant="outline" disabled={page * 10 >= history.data.total} onClick={() => { setPage(value => value + 1); setSelected(undefined) }}>{zh ? '下一页' : 'Next'}</Button>
            </div>
          ) : null}
        </>
      )}
      {selected === undefined ? null : (
        <div className="min-w-0 border-t border-border/70 pt-3">
          {detail.isPending ? (
            <p className="text-xs text-muted-foreground" role="status">{zh ? '正在读取详情…' : 'Loading details…'}</p>
          ) : detail.isError ? (
            <p className="text-xs text-destructive" role="alert">{zh ? '无法读取该病史详情' : 'This history record could not be read'}</p>
          ) : detail.data.source === 'local-completed' ? (
            'kind' in detail.data.record
              ? <InpatientHistorySummary record={detail.data.record} locale={locale} />
              : <OutpatientHistorySummary record={detail.data.record} locale={locale} />
          ) : null}
        </div>
      )}
    </div>
  )
}

export function DoctorHistoryPanel({ caseId, scope, locale }: { caseId: string; scope: string; locale: WorkspaceLocale }) {
  const zh = locale === 'zh-CN'
  const [open, setOpen] = useState(false)
  const title = doctorHistoryRegionLabel(locale)
  return (
    <div className="flex flex-col gap-1.5">
      <Button
        aria-expanded={open}
        className={cn(
          'h-7 w-fit max-w-full min-w-0 shrink gap-1.5 rounded-md border px-2.5 text-xs font-normal shadow-none',
          open
            ? 'border-info/50 bg-info/10 text-foreground aria-expanded:border-info/50 aria-expanded:bg-info/10 hover:bg-info/15'
            : 'border-border/80 bg-card text-foreground hover:bg-muted/50',
        )}
        onClick={() => setOpen(current => !current)}
        size="sm"
        type="button"
        variant="outline"
      >
        <HistoryIcon aria-hidden="true" className={cn('size-3.5 shrink-0', open ? 'text-info' : 'text-muted-foreground')} />
        <span className="min-w-0 truncate font-medium">{title}</span>
        {open ? (
          <ChevronUpIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
        ) : (
          <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </Button>
      {open ? (
        <section aria-label={title} className="overflow-hidden rounded-lg border border-border bg-card text-sm">
          <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
            <HistoryIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
            <Button
              aria-expanded={true}
              className="ml-auto h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setOpen(false)}
              size="xs"
              type="button"
              variant="ghost"
            >
              <ChevronUpIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '收起' : 'Collapse'}</span>
            </Button>
          </header>
          <DoctorHistoryContent caseId={caseId} scope={scope} locale={locale} />
        </section>
      ) : null}
    </div>
  )
}
