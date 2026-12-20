import type { ClinicalDocumentContent, DoctorCaseDetail, EncounterCompletionPreview, EncounterCompletionTarget } from '@clinmesh/contracts/his'
import { cn } from '@clinmesh/ui/lib/utils'
import { buildOutpatientClinicalScoreRevision, DiseasePackPopover } from '../cds/index.ts'
import type { WorkspaceLocale, WorkspaceMessages } from '../../shell/workspace-i18n.ts'

export function DoctorAssistantSummary({ detail, locale, messages, scope }: {
  completion: { data: EncounterCompletionPreview | undefined; isLoading: boolean; error: Error | null; refetch: () => void }
  detail: DoctorCaseDetail
  clinicalDocument?: ClinicalDocumentContent | undefined
  scope?: string
  locale: WorkspaceLocale
  messages: WorkspaceMessages
  onNavigateToCompletionTarget?: (target: EncounterCompletionTarget) => void
}): React.JSX.Element {
  const vitals = detail.presentation?.vitalSigns
  const chip = 'h-6 gap-1 rounded-md px-2 text-xs font-normal'
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-4 pb-2">
      {vitals === undefined ? null : <span className={cn(chip, 'inline-flex items-center border bg-muted/40 tabular-nums')} title={messages.vitalSigns}>
        <span className="sr-only">{messages.vitalSigns}：</span>
        {messages.vitalsFact.replace('{temperature}', String(vitals.temperatureC)).replace('{pulse}', String(vitals.pulseBpm))
          .replace('{respiration}', String(vitals.respirationBpm))
          .replace('{bloodPressure}', `${vitals.bloodPressure.systolicMmHg}/${vitals.bloodPressure.diastolicMmHg}`)
          .replace('{oxygen}', String(vitals.oxygenSaturationPct))}
        {vitals.weightKg === undefined ? '' : ` · ${vitals.weightKg} kg`}
        {vitals.heightCm === undefined ? '' : ` · ${vitals.heightCm} cm`}
      </span>}
      <DiseasePackPopover patientId={detail.patient.id} canWrite={detail.encounter.status === 'in-progress' && detail.status !== 'awaiting-doctor' && detail.careTeamAccess?.canWrite !== false && !detail.careTeamAccess?.handoffReadonly} chipClassName={cn(chip, 'border-info/40 bg-background/80 text-info')} locale={locale}
        revision={buildOutpatientClinicalScoreRevision(detail)} scope={scope} target={{ caseId: detail.caseId, kind: 'outpatient' }} />
    </div>
  )
}
