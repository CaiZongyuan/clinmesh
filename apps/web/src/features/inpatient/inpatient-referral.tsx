import { inpatientCatalogSchema, inpatientReferralResponseSchema } from '@clinmesh/contracts/inpatient'
import { Button } from '@clinmesh/ui/components/button'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { toast } from '@clinmesh/ui/components/toast'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@clinmesh/ui/components/dialog'
import { Field, FieldGroup, FieldLabel, FieldSet } from '@clinmesh/ui/components/field'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { apiGet, sessionQueryKey } from '../../shell/api-client.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { DiagnosisConfirmation, DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { InpatientWriteRecovery } from '../../shell/inpatient-write-recovery.tsx'
import { OrderComposerFooter } from '../../shell/order-composer-layout.tsx'
import { patientAge } from '../../shell/workspace-format.ts'

export function InpatientReferral({ diagnosisConfirmation, encounterId, encounterVersion, locale, openRequestNonce = 0, patient, registrationNumber, session }: {
  diagnosisConfirmation?: DiagnosisConfirmation | undefined
  encounterId: string; encounterVersion: string; locale: WorkspaceLocale; openRequestNonce?: number | undefined; session: SessionContext
  patient: DoctorCaseDetail['patient']; registrationNumber: DoctorCaseDetail['registrationNumber']
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const lastOpenNonceRef = useRef(openRequestNonce)
  useEffect(() => {
    if (openRequestNonce !== lastOpenNonceRef.current) {
      lastOpenNonceRef.current = openRequestNonce
      if (openRequestNonce > 0) setOpen(true)
    }
  }, [openRequestNonce])
  const [wardId, setWardId] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const catalog = useQuery({ queryKey: ['inpatient', 'referral-catalog', encounterId], enabled: open,
    queryFn: ({ signal }) => apiGet('/api/his/v1/inpatient/catalog', inpatientCatalogSchema, signal) })
  const wards = (catalog.data?.wards ?? []).filter(ward => ward.acceptingAdmissions !== false)
  const receivingWardId = wardId ?? (wards.length === 1 ? wards[0]!.id : null)
  const receivingWardName = wards.find(ward => ward.id === receivingWardId)?.name ?? (zh ? '目标病区' : 'the receiving ward')
  const formatHandoff = (autoAdmitted: boolean, wardLabel: string) => autoAdmitted
    ? (zh
        ? `住院证已开具，绿色通道已自动完成入院登记并分配病区床位。请点击顶栏科室切换进入「${wardLabel}」直接接诊查房。`
        : `Referral issued. Fast-track admission has automatically registered the patient and assigned a bed in ${wardLabel}. Switch to that ward from the top bar to continue inpatient care.`)
    : (zh
        ? '住院证已开具。下一步：登记员 → 住院登记 → 门诊住院证转收，选择本患者住院证并办理住院；完成后由病区护士接诊分床。'
        : 'Referral issued. Next: registrar → Admission registration → Outpatient referral. Select this patient’s referral and register the admission, then the ward nurse receives and assigns a bed.')
  const write = useInpatientWriteIntent(session, (command, response) => {
    void queryClient.invalidateQueries({ queryKey: ['inpatient'] })
    void queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    if (command.operation === 'inpatient.referral.issue' && command.input.encounterId === encounterId) {
      const parsed = inpatientReferralResponseSchema.safeParse(response)
      const autoAdmitted = session.previewMode === true && parsed.success && parsed.data.data.referral.status === 'received'
      const targetWardName = wards.find(ward => ward.id === command.input.wardId)?.name ?? receivingWardName
      setOpen(false)
      toast.add({
        type: 'success',
        title: zh ? '住院证已开具' : 'Admission referral issued',
        description: formatHandoff(autoAdmitted, targetWardName),
      })
    }
  })
  const messages = getWorkspaceMessages(locale)
  const error = catalog.error ?? write.storageFailure ?? write.mutation.error
  const completed = write.mutation.data?.command
  const issued = write.mutation.isSuccess && completed?.operation === 'inpatient.referral.issue' && completed.input.encounterId === encounterId
  const parsedReferral = issued ? inpatientReferralResponseSchema.safeParse(write.mutation.data?.response) : null
  const previewAutoAdmitted = session.previewMode === true && parsedReferral?.success === true && parsedReferral.data.data.referral.status === 'received'
  const hint = issued ? (zh ? '住院证已开具' : 'Referral issued') : write.mutation.isPending ? (zh ? '正在办理，请稍候' : 'Processing, please wait') : write.blocked ? (zh ? '请先恢复原住院操作' : 'Recover the original operation first')
    : receivingWardId === null ? (zh ? '请选择收治病区' : 'Choose a receiving ward') : !reason.trim() ? (zh ? '还差：住院原因' : 'Enter the admission reason')
      : (zh ? '核对后确认开具' : 'Review before issuing')
  const handoff = formatHandoff(previewAutoAdmitted, receivingWardName)
  const description = session.previewMode === true
    ? (zh
        ? '选择收治病区并说明住院原因；开具后将通过演示绿色通道自动完成入院登记与病区分配。'
        : 'Select the receiving ward and admission reason. In preview mode, admission registration and bed assignment complete automatically.')
    : (zh
        ? '选择收治病区，说明住院原因；开具后交登记处办理住院。'
        : 'Select the receiving ward and admission reason, then hand the referral to registration.')
  return <>{issued && !open ? <p role="status" aria-label={zh ? '住院证交接' : 'Admission referral handoff'} className="text-sm">{handoff}</p> : null}<Dialog open={open} pending={write.mutation.isPending} onOpenChange={setOpen}>
    <DialogTrigger render={<Button className="self-end" size="sm" variant={issued ? 'secondary' : 'outline'} />}>
      {issued ? <CheckIcon aria-hidden="true" data-icon="inline-start" /> : null}
      {issued ? (zh ? '已开具住院证' : 'Admission referral issued') : (zh ? '开具住院证' : 'Issue admission referral')}
    </DialogTrigger>
    <DialogContent className="sm:max-w-[600px]"><DialogHeader><DialogTitle>{zh ? '开具住院证' : 'Admission referral'}</DialogTitle>
      <DialogDescription>{description}</DialogDescription></DialogHeader>
      <form className="flex min-h-0 flex-col p-0" onSubmit={event => { event.preventDefault(); if (receivingWardId !== null && reason.trim() && !write.blocked && !issued) write.mutation.mutate({ operation: 'inpatient.referral.issue', input: { encounterId, encounterVersion, wardId: receivingWardId, reason } }) }}>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4">
        <section aria-label={zh ? '当前患者' : 'Current patient'} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg bg-muted/40 px-3 py-2 text-xs">
          <strong className="text-sm text-foreground">{patient.name}</strong>
          <span className="text-muted-foreground">{[messages[`gender_${patient.gender}` as 'gender_male'], patientAge(patient.birthDate) === undefined ? undefined : messages.patientAge.replace('{age}', String(patientAge(patient.birthDate)))].filter(Boolean).join(' · ')}</span>
          <span className="break-all text-muted-foreground">{zh ? '门诊号：' : 'Outpatient number: '}<span>{registrationNumber ?? (zh ? '未分配' : 'Not assigned')}</span></span>
          <span>{zh ? '已确认诊断：' : 'Confirmed diagnoses: '}<span className="text-muted-foreground">{diagnosisConfirmation?.entries.map(entry => entry.display).join('、') || (zh ? '尚未确认诊断' : 'No confirmed diagnosis')}</span></span>
        </section>
        <InpatientWriteRecovery write={write} locale={locale} />
        <FieldSet disabled={write.blocked}><FieldGroup>
        <Field><FieldLabel id="referral-ward-label" htmlFor={wards.length === 1 ? undefined : 'referral-ward'}>{zh ? '收治病区' : 'Receiving ward'}</FieldLabel>
          {wards.length === 1 ? <div aria-labelledby="referral-ward-label" className="text-sm" id="referral-ward" role="group"><span>{wards[0]!.name}</span> <span className="text-muted-foreground">{zh ? '（当前唯一收治病区）' : '(Only receiving ward)'}</span></div>
            : <WorkspaceSelect id="referral-ward" value={receivingWardId} onValueChange={setWardId} items={wards.map(ward => ({ value: ward.id, label: ward.name }))} />}</Field>
        <Field><div className="flex items-baseline justify-between gap-3"><FieldLabel htmlFor="referral-reason">{zh ? '住院原因' : 'Admission reason'}</FieldLabel><span className="text-xs tabular-nums text-muted-foreground" id="referral-reason-count">{reason.length} / 2000</span></div>
          <Textarea aria-describedby="referral-reason-count" id="referral-reason" maxLength={2000} placeholder={zh ? '例如：血压控制不佳伴头晕，需住院评估' : 'e.g. Uncontrolled blood pressure with dizziness requiring inpatient evaluation'} required rows={4} value={reason} onChange={event => setReason(event.currentTarget.value)} /></Field>
        {error ? <p role="alert">{getWorkspaceErrorMessage(error, messages)}</p> : null}
        {issued ? <p role="status" aria-label={zh ? '住院证交接' : 'Admission referral handoff'}>{handoff}</p> : null}
      </FieldGroup></FieldSet></div>
      <OrderComposerFooter hint={hint}>
        <DialogClose disabled={write.mutation.isPending} render={<Button type="button" variant="outline" />}>{zh ? '取消' : 'Cancel'}</DialogClose>
        <Button aria-busy={write.mutation.isPending || undefined} data-agent-confirm={zh ? '确认开具住院证' : 'Issue inpatient referral'} data-busy={write.mutation.isPending || undefined} data-unavailable={receivingWardId === null || !reason.trim() || write.blocked || issued ? '' : undefined} disabled={receivingWardId === null || !reason.trim() || write.blocked || issued} type="submit">{write.mutation.isPending ? <Spinner aria-hidden="true" data-icon="inline-start" /> : null}{write.mutation.isPending ? (zh ? '正在开具住院证' : 'Issuing referral') : (zh ? '确认开具住院证' : 'Issue referral')}</Button>
      </OrderComposerFooter></form>
    </DialogContent>
  </Dialog></>
}
