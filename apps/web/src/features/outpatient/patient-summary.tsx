import type { ClinicalDocumentContent, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Avatar, AvatarFallback, AvatarImage } from '@clinmesh/ui/components/avatar'
import { Badge } from '@clinmesh/ui/components/badge'
import { createAvatar } from '@dicebear/core'
import * as lorelei from '@dicebear/lorelei'
import { LockKeyholeIcon } from 'lucide-react'
import { RegistrationNumber } from '../../shell/registration-number.tsx'
import { WorkspacePatientCard } from '../../shell/workspace-card-layout.tsx'
import { formatShanghaiMinute, patientAge } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { createWorkingClinicalDocument } from './clinical-document-content.ts'

export { patientAge }

type WorkspaceMessages = ReturnType<typeof getWorkspaceMessages>
const avatarCache = new Map<string, string>()

function syntheticAvatar(name: string): string {
  const cached = avatarCache.get(name)
  if (cached !== undefined) return cached
  const avatar = createAvatar(lorelei, { seed: `clinmesh:${name}` }).toDataUri()
  avatarCache.set(name, avatar)
  return avatar
}

function triageAcuityLabel(code: string, messages: WorkspaceMessages): string {
  if (code === 'level-1') return messages.acuity_level1
  if (code === 'level-2') return messages.acuity_level2
  if (code === 'level-3') return messages.acuity_level3
  if (code === 'level-4') return messages.acuity_level4
  return code
}

export function PatientAvatar({ className = 'size-12', label, name }: {
  className?: string
  label: string
  name: string
}): React.JSX.Element {
  return (
    <Avatar aria-label={label} className={className} role="img">
      <AvatarImage alt="" src={syntheticAvatar(name)} />
      <AvatarFallback className="bg-info/15 font-semibold text-info">
        {name.slice(0, 1)}
      </AvatarFallback>
    </Avatar>
  )
}

export function VitalSummary({ label, value }: {
  label: string
  value: number | string
}): React.JSX.Element {
  return (
    <div className="flex items-baseline gap-1.5">
      <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xs font-medium tabular-nums">{value}</dd>
    </div>
  )
}

export function PatientBanner({
  headerActions,
  patientActions,
  assistant,
  detail,
  liveChiefComplaint,
  liveChiefComplaintPending,
  messages,
  statusText,
  workingDocument,
}: {
  headerActions?: React.ReactNode
  patientActions?: React.ReactNode
  assistant?: React.ReactNode
  detail: DoctorCaseDetail
  liveChiefComplaint?: string | undefined
  liveChiefComplaintPending?: boolean | undefined
  messages: WorkspaceMessages
  statusText: string
  workingDocument?: ClinicalDocumentContent | undefined
}): React.JSX.Element {
  const signed = detail.clinicalDocument?.signed
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
  const savedChiefComplaint = createWorkingClinicalDocument(detail).chiefComplaint
  const chiefComplaint = liveChiefComplaint !== undefined
    ? liveChiefComplaint
    : signed?.content.chiefComplaint ?? workingDocument?.chiefComplaint ?? savedChiefComplaint
  const unsavedChiefComplaint = signed === undefined && !liveChiefComplaintPending
    && (liveChiefComplaint !== undefined
      ? liveChiefComplaint !== savedChiefComplaint
      : workingDocument !== undefined && workingDocument.chiefComplaint !== savedChiefComplaint)
  const handoffReadonly = detail.careTeamAccess?.handoffReadonly === true
  const claimableAwaitingDoctor = detail.status === 'awaiting-doctor'
    && !handoffReadonly
    && detail.careTeamAccess?.canClaim === true
  const readOnly = detail.encounter.status !== 'in-progress'
    || handoffReadonly
    || (detail.careTeamAccess?.canWrite === false && !claimableAwaitingDoctor)
  const handoffUntil = detail.careTeamAccess?.readonlyUntil === undefined
    ? undefined
    : formatShanghaiMinute(detail.careTeamAccess.readonlyUntil)
  const handoffTitle = handoffReadonly
    ? (handoffUntil === undefined ? messages.handoffReadOnly : messages.handoffReadOnlyUntil.replace('{until}', handoffUntil))
    : undefined
  const age = patientAge(detail.patient.birthDate)
  const genderLabel = messages[`gender_${detail.patient.gender}` as 'gender_male']
  const ageLabel = age === undefined ? undefined : messages.patientAge.replace('{age}', String(age))
  return (
    <section aria-label={messages.selectedPatient} className="min-w-0 shrink-0 pt-1 [overflow-wrap:anywhere]"><WorkspacePatientCard className=" overflow-visible rounded-none bg-transparent py-1 ring-0">
      <div className="flex flex-col gap-1 px-4 py-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span aria-label={`${detail.patient.name} ${messages.patient}`} className="sr-only" role="img" />
          <h2 className="truncate text-xl font-semibold tracking-tight">{detail.patient.name}</h2>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">{ageLabel === undefined ? genderLabel : `${genderLabel} · ${ageLabel}`}</span>
            {detail.payerType === undefined ? null : <Badge variant="outline">{detail.payerType === 'social-insurance' ? messages.payerSocialInsurance : messages.payerSelfPay}</Badge>}
            {detail.triage === undefined ? null : (
              <Badge variant={detail.triage.acuityCode === 'level-1' || detail.triage.acuityCode === 'level-2' ? 'destructive' : detail.triage.acuityCode === 'level-3' ? 'warning' : 'outline'}>
                {triageAcuityLabel(detail.triage.acuityCode, messages)}
              </Badge>
            )}
            {detail.allergies.map(allergy => (
              <Badge className="h-auto max-w-full whitespace-normal" key={`${allergy.code}:${allergy.display}`} variant="destructive">
                <span className="sr-only">{messages.allergySummary} · </span>{allergy.display}
              </Badge>
            ))}
            {handoffReadonly ? (
              <Badge title={handoffTitle} variant="outline"><LockKeyholeIcon aria-hidden="true" />{messages.handoffReadOnly}</Badge>
            ) : readOnly ? (
              <Badge variant="outline"><LockKeyholeIcon aria-hidden="true" />{messages.encounterReadOnly}</Badge>
            ) : (
              <Badge className="border-transparent bg-info/10 text-info" variant="secondary">{statusText}</Badge>
            )}
          </div>
          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
            {headerActions}
            {patientActions === undefined || handoffReadonly || detail.careTeamAccess?.canWrite === false ? null : (
              <details key={detail.caseId} className="shrink-0 text-xs">
                <summary className="cursor-pointer">{messages.patient === '患者' ? '更多' : 'More'}</summary>
                <div className="flex flex-wrap gap-2 pt-2">{patientActions}</div>
              </details>
            )}
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <RegistrationNumber key={detail.caseId} messages={messages} registrationNumber={detail.registrationNumber} />
          <span className="min-w-0 flex-1 basis-36 truncate" title={chiefComplaint?.trim() ? chiefComplaint : messages.clinicalHistoryNotRecorded}>{messages.chiefComplaint}：{chiefComplaint?.trim() ? chiefComplaint : messages.clinicalHistoryNotRecorded}</span>
          {liveChiefComplaintPending ? (
            <Badge variant="outline">{messages.patient === '患者' ? '待核对' : 'Pending review'}</Badge>
          ) : unsavedChiefComplaint ? (
            <Badge title={messages.clinicalDocumentDraftUnsaved} variant="outline">{messages.clinicalDocumentDraftUnsavedShort}</Badge>
          ) : null}
        </div>
      </div>
      {assistant}
    </WorkspacePatientCard></section>
  )
}

export function PatientVitals({ detail, messages }: { detail: DoctorCaseDetail; messages: WorkspaceMessages }) {
  if (detail.presentation === null) return null
  const vitals = detail.presentation.vitalSigns
  return <dl className="flex flex-wrap gap-x-4 gap-y-2">
    <VitalSummary label={messages.temperatureC} value={vitals.temperatureC} />
    <VitalSummary label={messages.pulseBpm} value={vitals.pulseBpm} />
    <VitalSummary label={messages.respirationBpm} value={vitals.respirationBpm} />
    <VitalSummary label={messages.bloodPressure} value={`${vitals.bloodPressure.systolicMmHg}/${vitals.bloodPressure.diastolicMmHg}`} />
    <VitalSummary label={messages.oxygenSaturationPct} value={vitals.oxygenSaturationPct} />
    {vitals.weightKg === undefined ? null : <VitalSummary label={messages.weightKg} value={vitals.weightKg} />}
    {vitals.heightCm === undefined ? null : <VitalSummary label={messages.heightCm} value={vitals.heightCm} />}
  </dl>
}
