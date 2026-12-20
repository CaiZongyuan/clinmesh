import { inpatientRecordSchema } from '@clinmesh/contracts/inpatient-record'
import { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { RadioGroup, RadioGroupItem } from '@clinmesh/ui/components/radio-group'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { AlertCircleIcon, CheckCircle2Icon, CircleIcon } from 'lucide-react'
import { apiGet } from '../../shell/api-client.ts'
import { InpatientClinicalQualityBanner } from '../cds/index.ts'
import { SurgeryNoticeSummaryList, SurgicalConsentPreviewButton } from './inpatient-surgery-consent.tsx'
import { SurgeryExecutionExtrasSummary } from './inpatient-surgery-medications.tsx'
import { formatFen, formatShanghaiMinute } from '../../shell/workspace-format.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import type { z } from 'zod'
import { InpatientPrimaryAction } from '../../shell/inpatient-workspace-actions.tsx'
import { WorkspaceActionBar } from '../../shell/workspace-card-layout.tsx'
import { InpatientNumber } from '../../shell/inpatient-number.tsx'
import { inpatientAdmissionConditionLabel, inpatientChargeCategoryLabel, inpatientDepartureLabel } from '../../shell/inpatient-labels.ts'
import { patientAge } from '../../shell/workspace-format.ts'
import { useInpatientReviewDraft } from '../../shell/inpatient-review-draft.ts'
import { ReviewDraftFailure } from '../../shell/review-draft-failure.tsx'
import type { ReviewQueueCommand } from '../../shell/inpatient-review-queue.ts'

function Kv({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return <div className="flex min-w-0 flex-col gap-0.5">
    <span className="text-xs text-muted-foreground">{label}</span>
    <span className="break-words text-sm font-medium">{children}</span>
  </div>
}

export type InpatientRecordPhase = 'none' | 'submitted' | 'returned' | 'stale' | 'approved' | 'archived'
/** 区分离院或结算后的病案首页提交与住院期间仅为预分组保存的主操作快照。 */
export function inpatientRecordSubmitted(data: z.infer<typeof inpatientRecordSchema>): boolean {
  return Boolean(data.revision && (data.revision.snapshot.stay.departedAt !== undefined
    || data.revision.snapshot.fees.financialStatus === 'settled' || data.reviews.length > 0 || data.archive !== undefined))
}
/** 医生视角的病案首页进度：退回只算针对当前修订且来源未变的那次。 */
export function inpatientRecordPhase(data: z.infer<typeof inpatientRecordSchema>): InpatientRecordPhase {
  if (data.archive) return 'archived'
  if (!data.revision || !inpatientRecordSubmitted(data)) return 'none'
  if (data.revision.sourcesHash !== data.sourcesHash) return 'stale'
  if (data.reviewCurrent) return 'approved'
  const last = data.reviews.at(-1)
  return last?.revision === data.revision.revision && last.outcome === 'returned' ? 'returned' : 'submitted'
}

function RecordSurgeryNoticesDisclosure({ admission, session, locale }: { admission: InpatientAdmission; session: SessionContext; locale: WorkspaceLocale }): React.JSX.Element {
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const [open, setOpen] = useState(false)
  useEffect(() => { setOpen(false) }, [admission.id])
  const surgeries = useQuery({
    queryKey: ['inpatient', session.actor.workspaceId, session.actor.epoch, session.actor.practitionerRoleId, admission.id, 'surgeries'],
    enabled: open,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/surgeries`, inpatientSurgerySchema, signal),
  })
  const statusLabel = { requested: t('待准备', 'Preparation pending'), ready: t('已就绪', 'Ready'), 'standby-pci': t('待同台决策', 'Standby PCI'), completed: t('已实施', 'Completed'), cancelled: t('已取消', 'Cancelled') }
  return <details className="clinmesh-inpatient-disclosure" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('查看手术通知单与知情同意书', 'View surgery notices and informed consents')}</summary>
    {open ? <div className="flex flex-col gap-3 pt-2">
      {surgeries.isPending ? <Skeleton className="h-16 w-full" /> : null}
      {surgeries.error ? <Alert variant="destructive"><AlertDescription>{getWorkspaceErrorMessage(surgeries.error, getWorkspaceMessages(locale))}</AlertDescription></Alert> : null}
      {surgeries.data && surgeries.data.requests.length === 0 ? <p className="text-xs text-muted-foreground">{t('本次住院无手术申请单记录。', 'No surgery notice records in this admission.')}</p> : null}
      {surgeries.data?.requests.map(req => {
        const isRunning = Boolean(surgeries.data?.inProgress.some(exec => exec.requestId === req.id))
        const completedExecs = surgeries.data?.executions.filter(exec => exec.requestId === req.id) ?? []
        return <div key={req.id} className="flex flex-col gap-2 rounded-md border border-border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{req.plannedProcedure.coding.code} {req.plannedProcedure.coding.display}</span>
            <Badge variant="outline">{isRunning ? t('进行中', 'In progress') : req.status === 'standby-pci' && req.adHocPci?.status === 'converted' ? t('同台转 PCI 待实施', 'Converted to Ad-hoc PCI') : statusLabel[req.status]}</Badge>
            <span className="flex-1" />
            <SurgicalConsentPreviewButton admission={admission} request={req} locale={locale} />
          </div>
          <SurgeryNoticeSummaryList row={req} locale={locale} />
          {completedExecs.length <= 1
            ? <SurgeryExecutionExtrasSummary execution={completedExecs[0]} locale={locale} />
            : <div className="flex flex-col gap-1.5 border-t pt-2">
                {completedExecs.map(exec => (
                  <div key={exec.id} className="flex flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-medium">{exec.actualProcedure.coding.code} {exec.actualProcedure.coding.display}</span>
                      {exec.executionStage === 'ad-hoc-pci' ? <Badge variant="secondary">{t('同台转 PCI', 'Ad-hoc PCI')}</Badge> : null}
                    </div>
                    <SurgeryExecutionExtrasSummary execution={exec} locale={locale} />
                  </div>
                ))}
              </div>}
          {req.cancellation ? <p className="text-xs text-muted-foreground">{t('取消原因：', 'Cancellation: ')}{req.cancellation.note}</p> : null}
        </div>
      })}
    </div> : null}
  </details>
}

type Stage = 'orders' | 'surgery' | 'fees' | 'discharge'
function RecordSection({ label, subtitle, link, children }: { label: string; subtitle?: string | undefined; link?: { label: string; onClick: (() => void) | undefined } | undefined; children: React.ReactNode }): React.JSX.Element {
  return <section role="region" aria-label={label} className="flex min-w-0 flex-col gap-2 border-b pb-3 last:border-b-0 last:pb-0">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 className="text-sm font-semibold">{label}</h4>
        {subtitle ? <span className="text-xs text-muted-foreground">{subtitle}</span> : null}
      </div>
      {link?.onClick ? <Button variant="link" size="sm" onClick={link.onClick}>{link.label}</Button> : null}
    </div>
    {children}
  </section>
}

export function InpatientRecord({ admission, session, locale, write, catalog, onOpenStage, onBeforeRecordAction, continuation }: {
  admission: InpatientAdmission
  session: SessionContext
  locale: WorkspaceLocale
  write: ReturnType<typeof useInpatientWriteIntent>
  catalog?: z.infer<typeof inpatientCatalogSchema> | undefined
  onOpenStage?: (stage: Stage) => void
  onBeforeRecordAction?: ((command: ReviewQueueCommand) => boolean) | undefined
  continuation?: React.ReactNode
}): React.JSX.Element {
  const zh = locale === 'zh-CN', t = (cn: string, en: string) => zh ? cn : en
  const record = useQuery({ queryKey: ['inpatient', session.actor.workspaceId, session.actor.epoch, session.actor.practitionerRoleId, admission.id, 'record'], queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/record`, inpatientRecordSchema, signal) })
  const privateDraft = useInpatientReviewDraft(session, admission.patientId, admission.id, 'record')
  const { main: draft, setMain: setDraft, reason, setReason } = privateDraft
  const data = record.data, snapshot = data?.snapshot, archived = data?.archive !== undefined, doctor = session.actor.roleCode === 'inpatient-doctor', coder = session.actor.roleCode === 'medical-records'
  const canWrite = admission.careTeamAccess?.handoffReadonly !== true && admission.careTeamAccess?.canWrite !== false
  const expected = data ? { admissionId: admission.id, expectedRevision: data.revision?.revision ?? 0, expectedSourcesHash: data.sourcesHash } : null
  // 提交被拒（如来源或修订已被其他请求推进）后重读病案，才能看到新修订并放弃原选择。
  const submitFailed = write.mutation.isError && write.mutation.variables?.operation === 'inpatient.record.submit' && write.mutation.variables.input.admissionId === admission.id, refetchRecord = record.refetch
  useEffect(() => { if (submitFailed) void refetchRecord() }, [submitFailed, refetchRecord])
  const blocked = write.blocked || !canWrite || privateDraft.error || record.isFetching || record.isError || archived
  const draftFailure = <ReviewDraftFailure key={admission.id} failure={privateDraft.failure} locked={write.blocked} retry={privateDraft.retry} discardUnread={privateDraft.discardUnread} zh={zh} />
  const reviewRecord = (outcome: 'approved' | 'returned') => {
    if (!expected) return
    const command = { operation: 'inpatient.record.review' as const, input: { ...expected, outcome, ...(reason.trim() ? { reason: reason.trim() } : {}) } }
    if (!privateDraft.prepare(command)) return
    if (onBeforeRecordAction?.(command) === false) return
    write.mutation.mutate(command)
  }
  const archiveRecord = () => {
    if (!expected) return
    const command = { operation: 'inpatient.record.archive' as const, input: expected }
    if (onBeforeRecordAction?.(command) === false) return
    write.mutation.mutate(command)
  }
  const wardName = (id: string | undefined) => catalog?.wards.find(ward => ward.id === id)?.name ?? t('病区未登记', 'Ward unavailable')
  const bedName = catalog?.beds.find(bed => bed.id === (admission.bedId ?? admission.lastBedId))?.name
  const gender = snapshot?.patient.gender
  const genderLabel = gender === 'female' ? t('女', 'Female') : gender === 'male' ? t('男', 'Male') : gender === 'other' ? t('其他', 'Other') : t('未记录', 'Not recorded')
  const departureMethod = snapshot?.stay.departureMethod
  const departureLabel = departureMethod ? inpatientDepartureLabel(departureMethod, locale) : t('尚未离院', 'Not discharged')
  const timestamp = (value: string | undefined) => value === undefined ? '—' : formatShanghaiMinute(value).slice(5)
  const birthDate = snapshot?.patient.birthDate ?? t('未记录', 'Not recorded')
  const ageRefDate = snapshot?.stay.admittedAt ? new Date(Date.parse(snapshot.stay.admittedAt) + 8 * 60 * 60 * 1000) : new Date(Date.parse(admission.registeredAt) + 8 * 60 * 60 * 1000)
  const age = snapshot?.patient.birthDate ? patientAge(snapshot.patient.birthDate, ageRefDate) : undefined
  const genderBirthDisplay = `${genderLabel}${age !== undefined && age >= 0 ? ` · ${t(`${age} 岁`, `${age}y`)}` : ''} · ${birthDate}`
  const stayDays = snapshot?.stay.admittedAt && snapshot?.stay.departedAt
    ? Math.max(1, Math.floor((Date.parse(snapshot.stay.departedAt) - Date.parse(snapshot.stay.admittedAt)) / 86_400_000) + 1)
    : undefined
  const settled = admission.financialStatus === 'settled'
  const formalSubmitted = data ? inpatientRecordSubmitted(data) : false
  const coderReviewable = coder && !archived && settled && formalSubmitted
  const phase = data ? inpatientRecordPhase(data) : 'none'
  const operations = snapshot?.clinical.operations ?? []
  const canSubmitRecord = phase === 'none' || phase === 'returned' || phase === 'stale'
  const previousMain = snapshot?.clinical.mainProcedureExecutionId ?? null
  const selectedMain = draft?.main ?? (previousMain && operations.some(item => item.id === previousMain) ? previousMain : null)
  const canSavePrimary = canWrite && !settled && !archived && (admission.status === 'admitted' || admission.status === 'discharge-pending')
  const showInStayPrimary = canSavePrimary && operations.length > 0
  const staleDraft = Boolean(draft && data && (draft.hash !== data.sourcesHash || draft.revision !== (data.revision?.revision ?? 0)))
  const submittingRecord = write.mutation.isPending && write.mutation.variables?.operation === 'inpatient.record.submit' && write.mutation.variables.input.admissionId === admission.id
  const open = (stage: Stage) => !archived && onOpenStage ? () => onOpenStage(stage) : undefined
  const recordLoadState = <>
    <h3 className="sr-only">{t('住院病案首页核心字段集', 'Inpatient record core fields')}</h3>
    {record.isPending ? <Skeleton className="h-24 w-full" /> : null}
    {record.error ? <Alert variant="destructive"><AlertDescription>{t('病案读取失败：', 'Medical record failed to load: ')}{getWorkspaceErrorMessage(record.error, getWorkspaceMessages(locale))}<Button variant="outline" size="sm" onClick={() => void record.refetch()}>{t('重试病案', 'Retry medical record')}</Button></AlertDescription></Alert> : null}
  </>
  const patientAndStaySections = snapshot && data && (!doctor || settled) ? <>
    <RecordSection label={t('患者基本信息', 'Patient information')}>
      <div className="grid gap-3 sm:grid-cols-3">
        <Kv label={t('姓名', 'Name')}>{snapshot.patient.name}</Kv>
        <Kv label={t('性别 / 出生日期', 'Gender / birth date')}>{genderBirthDisplay}</Kv>
        <div>{data.recordNumber ? <InpatientNumber locale={locale} number={data.recordNumber} label={t('病案号', 'Record number')} /> : <Kv label={t('病案号', 'Record number')}>—</Kv>}</div>
      </div>
    </RecordSection>
    <RecordSection label={t('住院过程', 'Hospital stay')}>
      <div className="grid gap-3 sm:grid-cols-3">
        <div><InpatientNumber locale={locale} number={snapshot.stay.inpatientNumber} /></div>
        {[
          [t('住院次数', 'Admission count'), snapshot.patient.admissionCount],
          [t('实际入科', 'Received at'), timestamp(snapshot.stay.admittedAt)],
          [t('入院病区', 'Initial ward'), `${wardName(snapshot.stay.initialWardId)}${bedName ? ` · ${bedName}` : ''}`],
          [t('实际离院', 'Departed at'), timestamp(snapshot.stay.departedAt)],
          [t('住院天数', 'Length of stay'), stayDays !== undefined ? t(`${stayDays} 天`, `${stayDays} days`) : '—'],
          [t('离院方式 / 出院病区', 'Departure method / discharge ward'), `${departureLabel} · ${wardName(snapshot.stay.dischargeWardId)}${bedName ? ` · ${bedName}` : ''}`],
          [doctor ? t('转科', 'Transfers') : t('转科记录', 'Transfers'), snapshot.stay.transfers.length === 0 ? t('无', 'None') : snapshot.stay.transfers.map(item => `${wardName(item.sourceWardId)} → ${wardName(item.targetWardId)}${doctor ? '' : ` · ${timestamp(item.receivedAt)}`}`).join('；')],
          ...(doctor ? [[t('离院后 31 天内再住院计划', '31-day readmission plan'), t('无', 'None')] as const] : []),
        ].map(([k, v]) => <Kv key={String(k)} label={String(k)}>{v}</Kv>)}
      </div>
    </RecordSection>
  </> : null
  const feeSection = snapshot && (!doctor || settled) ? <RecordSection label={t('病案费用', 'Record fees')} link={doctor && !archived ? { label: t('逐笔明细在「费用」页签', 'Itemised charges are under Charges'), onClick: open('fees') } : undefined}>
    <div className="grid gap-3 sm:grid-cols-3">
      <Kv label={t('医疗费用合计', 'Net medical charges')}>{formatFen(snapshot.fees.chargesFen, locale)}</Kv>
      {Object.entries(snapshot.fees.categoryNetFen).map(([kind, amount]) => <Kv key={kind} label={inpatientChargeCategoryLabel(kind, locale)}>{formatFen(amount, locale)}</Kv>)}
      <Kv label={t('结算', 'Settlement')}>{snapshot.fees.settlement ? timestamp(snapshot.fees.settlement.settledAt) : doctor ? t('未结算', 'Not settled') : '—'}</Kv>
    </div>
  </RecordSection> : null
  if (doctor) {
    const entries = snapshot?.clinical.diagnosis.entries ?? [], primaries = entries.filter(entry => entry.role === 'primary')
    const unsourced = entries.filter(entry => !entry.coding.releaseId).length
    const lastReview = data?.reviews.at(-1)
    const checks: Array<{ key: string; done: boolean; title: string; owner: string; detail: string; go?: { label: string; stage: Stage } }> = [
      { key: 'primary', done: primaries.length === 1, title: t('主诊断', 'Primary diagnosis'), owner: primaries.length === 1 ? '' : t('你', 'You'),
        detail: primaries.length === 1 ? `${primaries[0]!.coding.display}（${primaries[0]!.coding.code}）· ${t('唯一', 'unique')}` : primaries.length === 0 ? t('尚无主诊断', 'No primary diagnosis yet') : t(`有 ${primaries.length} 项主诊断，只能保留 1 项`, `${primaries.length} primary diagnoses; keep one`),
        ...(primaries.length === 1 ? {} : { go: { label: t('去诊断医嘱', 'Open orders'), stage: 'orders' as const } }) },
      { key: 'coding', done: entries.length > 0 && unsourced === 0, title: t('诊断编码', 'Diagnosis coding'), owner: entries.length > 0 && unsourced === 0 ? '' : t('你', 'You'),
        detail: entries.length === 0 ? t('尚无正式诊断', 'No formal diagnosis yet') : unsourced === 0 ? t('均来自固定临床版 2022', 'All from the fixed 2022 clinical edition') : t(`${unsourced} 项诊断来源待核对`, `${unsourced} diagnosis sources need review`),
        ...(entries.length > 0 && unsourced === 0 ? {} : { go: { label: t('去诊断医嘱', 'Open orders'), stage: 'orders' as const } }) },
      { key: 'departure', done: snapshot?.stay.departureMethod !== undefined, title: t('离院信息', 'Departure'), owner: snapshot?.stay.departureMethod ? '' : t('病区护士', 'Ward nurse'),
        detail: snapshot?.stay.departureMethod ? `${inpatientDepartureLabel(snapshot.stay.departureMethod, locale)} · ${snapshot.stay.departedAt ? timestamp(snapshot.stay.departedAt) : ''}` : t('护士办理离院后自动带入', 'Filled in when the ward nurse records departure'),
        ...(snapshot?.stay.departureMethod ? {} : { go: { label: t('去出院', 'Open discharge'), stage: 'discharge' as const } }) },
      { key: 'main', done: operations.length > 0 && previousMain !== null, title: t('主操作', 'Primary procedure'), owner: t('你', 'You'),
        detail: operations.length === 0 ? t('尚无已实施操作；完成后选择并保存本次主操作', 'No performed procedure yet; choose and save the primary procedure after completion') : previousMain ? t('已保存本次主操作，提交首页时再次核对', 'Primary procedure saved; review again when submitting the record') : t(`${operations.length} 项已实施操作，请选择并保存本次主操作`, `${operations.length} performed procedures; choose and save the primary procedure`),
        ...(operations.length === 0 ? { go: { label: t('去手术', 'Open surgery'), stage: 'surgery' as const } } : {}) },
      { key: 'fees', done: false, title: t('费用', 'Charges'), owner: t('收费员', 'Cashier'), detail: `${t('当前累计 ', 'Current charges ')}${formatFen(snapshot?.fees.chargesFen ?? 0, locale)} · ${t('结算后费用固定；结算前有变化都要重新提交', 'Charges are fixed at settlement; any earlier change needs resubmission')}`,
        go: { label: t('看费用', 'Open charges'), stage: 'fees' as const } },
    ]
    const history = data ? [
      ...data.revision ? [{ at: data.revision.recordedAt, text: formalSubmitted ? t(`第 ${data.revision.revision} 次提交首页`, `You submitted the record (#${data.revision.revision})`) : t('在院已保存主操作依据', 'Primary procedure saved in stay') }] : [],
      ...data.reviews.map(review => ({ at: review.recordedAt, text: review.outcome === 'approved' ? t('病案人员编码审核通过', 'Medical records approved coding') : `${t('病案人员退回：', 'Returned by medical records: ')}${review.reason ?? ''}` })),
      ...data.archive ? [{ at: data.archive.recordedAt, text: t('病案人员归档', 'Archived by medical records') }] : [],
    ].sort((a, b) => a.at.localeCompare(b.at)) : []
    const mainPicker = canWrite && (showInStayPrimary || (operations.length > 0 && canSubmitRecord)) ? <>
      <RadioGroup
        aria-label={t('本次主操作', 'Primary procedure')}
        className="flex flex-col gap-1.5"
        disabled={blocked || staleDraft}
        name={`inpatient-record-main-${admission.id}`}
        value={selectedMain ?? ''}
        onValueChange={value => setDraft(current => ({ main: value, revision: current?.revision ?? expected!.expectedRevision, hash: current?.hash ?? expected!.expectedSourcesHash }))}
      >
        {operations.map(item => (
          <label key={item.id} className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm has-data-checked:border-primary has-data-checked:bg-muted">
            <RadioGroupItem aria-label={`${item.actualProcedure.coding.code} ${item.actualProcedure.coding.display}`} value={item.id} />
            <span className="font-medium">{item.actualProcedure.coding.code} {item.actualProcedure.coding.display}</span>
            <span className="ml-auto text-xs tabular-nums text-muted-foreground">{timestamp(item.performedAt)}{item.performedBy ? ` · ${item.performedBy}` : ''}</span>
          </label>
        ))}
      </RadioGroup>
      <p className="text-xs text-muted-foreground">{t('选一项作为本次主操作。DRG 分组按这里的主操作计算。', 'Choose one primary procedure. DRG grouping uses it.')}</p>
    </> : <div className="grid gap-2 text-sm">{operations.length === 0 ? <span className="text-muted-foreground">{t('本次无已实施操作', 'No performed procedure in this admission')}</span>
      : operations.map(item => <Kv key={item.id} label={item.id === previousMain || item.primary ? t('主操作', 'Primary procedure') : t('其他操作', 'Other procedure')}>{item.actualProcedure.coding.code} {item.actualProcedure.coding.display} · {timestamp(item.performedAt)}{item.performedBy ? ` · ${item.performedBy}` : ''}</Kv>)}</div>
    const fields = snapshot && data && settled ? <div role="region" aria-label={t('病案首页核心字段', 'Record core fields')} className="clinmesh-inpatient-preparation gap-3">
      {patientAndStaySections}
      <RecordSection label={t('正式诊断', 'Formal diagnoses')} subtitle={t('国家临床版 2022', 'National clinical edition 2022')} link={!archived ? { label: t('去诊断医嘱', 'Open orders'), onClick: open('orders') } : undefined}><div className="grid gap-2">
        {entries.length === 0 ? <span className="text-sm text-muted-foreground">{t('暂无正式诊断', 'No formal diagnosis')}</span> : entries.map(entry => <Kv key={entry.conditionId} label={entry.role === 'primary' ? t('主诊断', 'Primary') : t('次诊断', 'Secondary')}>
          {entry.coding.code} {entry.coding.display} · {t('入院病情：', 'On admission: ')}{inpatientAdmissionConditionLabel(entry.admissionCondition, locale)}{entry.coding.releaseId ? '' : ` · ${t('来源待核对', 'source needs review')}`}</Kv>)}
      </div></RecordSection>
      <RecordSection label={operations.length > 0 && canSubmitRecord ? t('实际操作 · 确认本次主操作', 'Performed procedures · confirm primary') : t('实际操作', 'Performed procedures')} subtitle={t('ICD-9-CM-3 临床版 3.0', 'ICD-9-CM-3 clinical edition 3.0')} link={!archived ? { label: t('去手术', 'Open surgery'), onClick: open('surgery') } : undefined}><div className="flex flex-col gap-2">
        {mainPicker}
        <RecordSurgeryNoticesDisclosure admission={admission} session={session} locale={locale} />
      </div></RecordSection>
      {feeSection}
    </div> : null
    const savePrimaryBlocked = blocked || staleDraft || !selectedMain || selectedMain === previousMain
    const submitBlocked = blocked || staleDraft || !settled || (operations.length > 0 && !selectedMain)
    const submitLabel = phase === 'none' ? t('提交病案首页', 'Submit record') : t('重新提交病案首页', 'Resubmit record')
    const submitReason = admission.status === 'registered' ? t('患者待入科，接诊后再提交。', 'Receive the patient before submitting.')
      : !settled ? t('出院结算后才能提交', 'Submit after discharge settlement')
        : staleDraft ? t('来源已变化，请放弃原选择后重新核对提交', 'Sources changed; discard selection and review before submitting')
          : operations.length > 0 && !selectedMain ? t('还差：确认本次主操作', 'Confirm the primary procedure')
            : t('提交后交病案人员编码审核', 'Medical records reviews coding next')
    const submitAction = (clinicalOverride?: ClinicalOverrideInput) => {
      if (!expected) return
      const command = {
        operation: 'inpatient.record.submit' as const,
        input: {
          ...expected,
          expectedRevision: draft?.revision ?? expected.expectedRevision,
          expectedSourcesHash: draft?.hash ?? expected.expectedSourcesHash,
          mainProcedureExecutionId: selectedMain,
          ...(clinicalOverride === undefined ? {} : { clinicalOverride }),
        },
      }
      if (privateDraft.prepare(command)) write.mutation.mutate(command)
    }
    const discardDraftButton = staleDraft ? <Button variant="outline" disabled={blocked} onClick={() => setDraft(null)}>{t('放弃原主操作选择，重新审阅来源', 'Discard selection and review updated sources')}</Button> : null
    const savedAt = data?.revision ? timestamp(data.revision.recordedAt) : ''
    return <section aria-label={t('住院病案首页核心字段集', 'Inpatient record core fields')} className="flex min-w-0 flex-col gap-3">
      {draftFailure}
      {recordLoadState}
      {snapshot && data ? <>
        {(phase === 'returned' && lastReview) || phase === 'stale' ? <div role="status" className="flex flex-col gap-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          <b className="text-warning">{phase === 'returned' && lastReview ? `${t('病案人员退回', 'Returned by medical records')} · ${timestamp(lastReview.recordedAt)}` : t('提交后来源有变化', 'Sources changed after submission')}</b>
          <span>{phase === 'returned' && lastReview ? lastReview.reason : t('诊断、操作或费用在提交后有变化。病案人员只能审核最新内容，请核对后重新提交。', 'Diagnoses, procedures or charges changed after submission. Medical records can only review the latest content, so review and resubmit.')}</span>
        </div> : null}
        {!settled ? <>
          <p className="flex items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm"><AlertCircleIcon aria-hidden="true" className="size-4 shrink-0" />{admission.status === 'departed'
            ? t('患者已离院，等收费员结算。结算后费用固定，再提交病案首页。下面是提交时要满足的条件。', 'The patient has departed and awaits settlement. Submit the record once charges are fixed. These are the submission conditions.')
            : t('患者在院中。可先确认诊断和主操作，更新 DRG 预分组；离院和结算后再核对完整病案首页并提交审核。', 'While the patient is in hospital, confirm diagnoses and the primary procedure for DRG pre-grouping. Review and submit the complete record after departure and settlement.')}</p>
          {showInStayPrimary ? <section aria-label={t('在院主操作与预分组', 'Primary procedure for pre-grouping')} className="clinmesh-inpatient-preparation">
            <h4 className="font-medium">{t('在院主操作与预分组', 'Primary procedure for pre-grouping')}</h4>
            {mainPicker}
            {staleDraft ? <p role="status" className="text-xs text-warning">{t('来源或修订已变化，原选择未自动改写；请放弃原选择并核对当前操作后重新保存。', 'Sources or revision changed; discard the previous selection and review current procedures before saving.')}</p> : null}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{t('保存后按当前实际操作更新预分组；出院结算后仍需核对并提交完整首页。', 'Saving updates pre-grouping from performed procedures. Review and submit the complete record after settlement.')}</p>
              <div className="flex flex-wrap items-center gap-2">
                {discardDraftButton}
                <Button data-agent-confirm={t('保存主操作，更新预分组', 'Save primary procedure and update grouping')} data-unavailable={!submittingRecord && savePrimaryBlocked || undefined} disabled={savePrimaryBlocked} onClick={() => submitAction()}>{t('保存主操作，更新预分组', 'Save primary procedure and update grouping')}</Button>
              </div>
            </div>
          </section> : null}
          <section aria-label={t('提交首页前', 'Before submitting')} className="clinmesh-inpatient-preparation">
            <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-medium">{t('提交首页前', 'Before submitting')}</h4><Badge variant="outline">{t('出院结算后提交', 'Submit after settlement')}</Badge></div>
            <ul className="clinmesh-inpatient-preparation-list">{checks.map(item => <li key={item.key} data-complete={item.done}>
              {item.done ? <CheckCircle2Icon aria-hidden="true" /> : <CircleIcon aria-hidden="true" />}
              <div><strong>{item.title}</strong><span className="text-muted-foreground">{item.detail}</span></div>
              <div className="clinmesh-inpatient-preparation-owner">
                {item.owner ? <span>{item.owner}</span> : null}
                {item.go && onOpenStage ? <Button variant="link" size="sm" onClick={() => onOpenStage(item.go!.stage)}>{item.go.label}</Button> : null}
              </div>
            </li>)}</ul>
          </section>
          <RecordSurgeryNoticesDisclosure admission={admission} session={session} locale={locale} />
        </> : fields}
        {settled && history.length > 0 ? <section aria-label={t('提交与审核记录', 'Submission and review history')} className="clinmesh-inpatient-preparation"><h4 className="font-medium">{t('提交与审核记录', 'Submission and review history')}</h4>
          <ul className="clinmesh-inpatient-preparation-list">{history.map(item => <li key={`${item.at}-${item.text}`} className="!grid-cols-[auto_minmax(0,1fr)]"><time className="tabular-nums text-muted-foreground" dateTime={item.at}>{timestamp(item.at)}</time><span>{item.text}</span></li>)}</ul></section> : null}
        {!settled && data.revision ? <p className="text-sm text-muted-foreground">{t(`主操作依据已保存 · ${savedAt}`, `Primary procedure saved · ${savedAt}`)}</p> : null}
        {settled ? <p className="text-xs text-muted-foreground">{t('核心字段集用于本系统审核归档，不能直接用于国家首页或医保清单上报。', 'The core field set supports review and archive here; it is not a national record or insurance reporting dataset.')}</p> : null}
        <InpatientClinicalQualityBanner admissionId={admission.id} locale={locale} match={settled} onSubmitOverride={override => submitAction(override)} operation="inpatient.record.submit" pending={submitBlocked} write={write} />
        {phase === 'archived' ? (
          <InpatientPrimaryAction stage="record">
            <WorkspaceActionBar tone="complete" reason={t('病案已归档，只读可查', 'Archived record is read only')} />
          </InpatientPrimaryAction>
        ) : canWrite ? (
          <InpatientPrimaryAction stage="record">{canSubmitRecord || !settled ? <WorkspaceActionBar tone={submitBlocked ? 'blocked' : 'normal'} reason={submitReason}
            busy={submittingRecord && !settled ? t('正在保存主操作', 'Saving primary procedure') : undefined}
            action={<>{!showInStayPrimary ? discardDraftButton : null}<Button data-agent-confirm={submitLabel} disabled={submitBlocked} onClick={() => submitAction()}>{submitLabel}</Button></>} />
            : <WorkspaceActionBar showWithoutAction reason={phase === 'approved' ? t('编码审核通过，等病案人员归档', 'Coding approved; waiting for medical records to archive')
              : t('等病案人员编码审核；诊断、操作或费用变化后需要重新提交', 'Waiting for coding review; resubmit if diagnoses, procedures or charges change')} />}</InpatientPrimaryAction>
        ) : null}
      </> : null}
    </section>
  }
  const staleSources = Boolean(data?.revision && data.revision.sourcesHash !== data.sourcesHash)
  const coreFields = snapshot && data ? <div className="clinmesh-inpatient-preparation gap-3">
    <div className="text-xs font-semibold text-foreground">{t('住院病案首页核心字段集', 'Inpatient record core fields')}</div>
    {patientAndStaySections}
    <RecordSection label={t('正式诊断与实际操作', 'Diagnoses and performed procedures')} subtitle={coder ? t('国家临床版 2022 · ICD-9-CM-3 临床版 3.0', 'Clinical edition 2022 · ICD-9-CM-3 3.0') : undefined}>
      <div className="flex flex-col gap-2">
        {snapshot.clinical.diagnosis.entries.length === 0 ? <p className="text-sm text-muted-foreground">{t('暂无正式诊断', 'No formal diagnosis')}</p> : snapshot.clinical.diagnosis.entries.map(entry => <div key={entry.conditionId} className="flex min-w-0 flex-col gap-1 rounded-md border border-border px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={entry.role === 'primary' ? 'default' : 'outline'}>{entry.role === 'primary' ? t('主诊断', 'Primary') : t('次诊断', 'Secondary')}</Badge>
            <span className="text-sm font-medium">{entry.coding.code} {entry.coding.display}</span>
            <span className="text-xs text-muted-foreground">{t('入院病情：', 'On admission: ')}{inpatientAdmissionConditionLabel(entry.admissionCondition, locale)}</span>
          </div>
          {coder && !entry.coding.releaseId ? <span className="text-xs text-muted-foreground">{t('诊断来源待核对，暂不能审核归档。', 'Confirm the diagnosis source before review and archive.')}</span> : null}
        </div>)}
        {snapshot.clinical.operations.length === 0 ? <p className="text-sm text-muted-foreground">{t('本次无已实施操作', 'No performed procedure in this admission')}</p> : snapshot.clinical.operations.map(item => <div key={item.id} className="flex min-w-0 flex-col gap-1 rounded-md border border-border px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={item.primary ? 'default' : 'outline'}>{item.primary ? t('主操作', 'Primary procedure') : t('其他操作', 'Other procedure')}</Badge>
            <span className="text-sm font-medium">{item.actualProcedure.coding.code} {item.actualProcedure.coding.display}</span>
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">{timestamp(item.performedAt)}{item.performedBy ? ` · ${item.performedBy}` : ''}</span>
        </div>)}
        <RecordSurgeryNoticesDisclosure admission={admission} session={session} locale={locale} />
        {coder ? <details className="clinmesh-inpatient-disclosure"><summary>{t('查看编码与上报范围', 'Coding and reporting scope')}</summary><p className="text-xs text-muted-foreground">{t('诊断采用固定临床版2022来源（原始工作簿权威身份尚未独立验证）；操作采用临床版3.0固定有界摘录。核心字段集不能直接用于国家首页或医保清单上报。', 'Diagnosis uses the fixed 2022 clinical source, whose original workbook authority is not independently verified; procedures use a bounded 3.0 excerpt. This core set is not a national reporting dataset.')}</p></details> : null}
      </div>
    </RecordSection>
    {feeSection}
    {data.revision || data.reviews.length > 0 || archived || coder ? <RecordSection label={t('审核与归档记录', 'Review and archive history')}>
      <div className="flex flex-col gap-2">
        {data.revision ? <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">{formalSubmitted ? t(`第 ${data.revision.revision} 次提交`, `Submission #${data.revision.revision}`) : t('在院已保存主操作（待结算后提交首页）', 'Primary procedure saved in stay (awaiting settlement submission)')}</span>
          <span className="text-xs tabular-nums text-muted-foreground">{timestamp(data.revision.recordedAt)}</span>
        </div> : null}
        {data.reviews.length === 0 && !data.revision ? <p className="text-sm text-muted-foreground">{t('暂无编码审核记录', 'No coding review yet')}</p> : data.reviews.map(review => <div key={review.id} className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <Badge variant={review.outcome === 'approved' ? 'success' : 'destructive'}>{review.outcome === 'approved' ? t('审核通过', 'Approved') : t('退回', 'Returned')}</Badge>
          <span className="text-muted-foreground">{t(`第 ${review.revision} 次提交`, `Submission #${review.revision}`)}</span>
          <span className="text-xs tabular-nums text-muted-foreground">{timestamp(review.recordedAt)}{review.reason ? ` · ${review.reason}` : ''}</span>
        </div>)}
        {archived ? <p className="text-sm text-muted-foreground">{t('归档', 'Archived')} <span className="tabular-nums">{timestamp(data.archive!.recordedAt)}</span></p> : null}
        {canWrite && coderReviewable && !data.reviewCurrent ? <Field className="pt-1">
          <FieldLabel htmlFor="inpatient-record-return-reason">{t('编码审核说明', 'Coding review note')}</FieldLabel>
          <Textarea id="inpatient-record-return-reason" disabled={write.blocked || privateDraft.failure === 'read'} rows={2} value={reason} maxLength={2000} placeholder={t('退回医生修订时必填；审核通过选填', 'Required when returning to physician; optional when approving')} onChange={event => setReason(event.currentTarget.value)} />
        </Field> : null}
      </div>
    </RecordSection> : null}
  </div> : null
  return <section aria-label={t('住院病案首页核心字段集', 'Inpatient record core fields')} className="flex min-w-0 flex-col gap-4">
  {draftFailure}
  {continuation}
  <div className="flex flex-col gap-3">
    {recordLoadState}
    {snapshot && data ? <>
     {archived ? <InpatientPrimaryAction stage="record"><WorkspaceActionBar tone="complete" reason={t('病案已归档，只读可查', 'Archived record is read only')} /></InpatientPrimaryAction> : null}
     {coderReviewable && data.reviewCurrent && !staleSources ? <p role="status" className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-xs text-success">✓ {t('编码审核已通过，核对无误后可归档病案；归档后病案与分组结果锁定为只读', 'Coding review passed; verify and archive the record. Once archived, the record and grouping result are locked as read-only')}</p> : null}
     {formalSubmitted && staleSources ? <p role="status" className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">{t('来源已变化，请医生重新审阅并提交首页修订', 'Sources changed; physician must review and resubmit')}</p> : null}
     {coreFields}
     {coder && canWrite && !archived ? <InpatientPrimaryAction stage="record" priority={10}>{!coderReviewable
       ? <WorkspaceActionBar showWithoutAction tone="blocked" reason={!settled ? t('患者尚未出院结算，等结算并提交病案首页后再审核。', 'Wait for discharge settlement and record submission before coding review.') : t('等住院医生核对并提交病案首页后再审核。', 'Wait for the inpatient doctor to review and submit the record before coding review.')} />
       : !data.reviewCurrent
         ? <WorkspaceActionBar tone={blocked || staleSources ? 'blocked' : 'normal'} reason={staleSources ? t('等住院医生重新核对并提交首页。', 'Wait for the inpatient doctor to review and resubmit the record.') : t('核对诊断与操作编码后通过或退回', 'Review diagnosis and procedure coding, then approve or return')}
           action={<><Button variant="outline" data-agent-confirm={t('退回医生修订病案', 'Return medical record to physician')} disabled={blocked || !reason.trim() || staleSources} onClick={() => reviewRecord('returned')}>{t('退回医生修订', 'Return to physician')}</Button><Button data-agent-confirm={t('确认编码审核通过', 'Approve medical record coding')} disabled={blocked || staleSources} onClick={() => reviewRecord('approved')}>{t('编码审核通过', 'Approve coding')}</Button></>} />
         : <WorkspaceActionBar tone={blocked || admission.status !== 'cleared' || !settled ? 'blocked' : 'normal'}
           reason={!settled ? t('等收费员结算后归档。', 'Wait for cashier settlement before archiving.') : admission.status !== 'cleared' ? t('等病区护士清床后归档。', 'Wait for the ward nurse to clear the bed before archiving.') : t('编码审核已通过，可归档病案', 'Coding review passed; ready to archive')}
           action={<Button data-agent-confirm={t('确认归档病案', 'Confirm archiving medical record')} disabled={blocked || admission.status !== 'cleared' || !settled} onClick={archiveRecord}>{t('归档病案', 'Archive record')}</Button>} />}</InpatientPrimaryAction> : null}
    </> : null}
   </div>
 </section>
}
