import type { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import type { DoctorCaseDetail, EncounterCompletionItem, EncounterCompletionPreview, EncounterCompletionTarget } from '@clinmesh/contracts/his'
import { isActiveOutpatientPrescription } from '@clinmesh/core/medication-safety'
import { Button } from '@clinmesh/ui/components/button'
import { CircleAlertIcon, CheckCircleIcon } from 'lucide-react'
import type { WorkspaceLocale, WorkspaceMessages } from '../../shell/workspace-i18n.ts'

const checklistLabels: Record<WorkspaceLocale, Record<EncounterCompletionItem['code'], string>> = {
  'zh-CN': {
    'primary-diagnosis-confirmed': '主诊断确认',
    'clinical-document-signed': '门诊病历签署',
    'required-reports-acknowledged': '必需报告查阅',
    'medication-conclusion-recorded': '用药结论记录',
    'no-pending-drafts': '待提交草稿处理',
    'disposition-complete': '处置方案',
    'follow-up-complete': '随访安排',
    'no-unsigned-adopted-changeset': '已采纳变更签批',
    'structured-directives-acknowledged': '结构化指令录入确认',
  },
  'en-US': {
    'primary-diagnosis-confirmed': 'Primary diagnosis',
    'clinical-document-signed': 'Record signed',
    'required-reports-acknowledged': 'Reports reviewed',
    'medication-conclusion-recorded': 'Medication plan',
    'no-pending-drafts': 'Drafts resolved',
    'disposition-complete': 'Disposition',
    'follow-up-complete': 'Follow-up',
    'no-unsigned-adopted-changeset': 'Changeset signed',
    'structured-directives-acknowledged': 'Directives acknowledged',
  },
}

export function encounterCompletionItemLabel(code: EncounterCompletionItem['code'], locale: WorkspaceLocale): string {
  return checklistLabels[locale][code]
}

/** 完诊检查项去向所在的病例区页签名；放射、病理与检验共用“检验检查”分区。 */
export function encounterCompletionTargetSectionLabel(target: EncounterCompletionTarget, messages: WorkspaceMessages): string {
  if (target === 'diagnosis') return messages.diagnosis
  if (target === 'clinical-document') return messages.medicalRecord
  if (target === 'medication-conclusion') return messages.prescription
  return messages.laboratoryAndExamination
}

function completionGoToLabels(item: EncounterCompletionItem, locale: WorkspaceLocale, messages: WorkspaceMessages): { visible: string; aria: string } {
  const section = encounterCompletionTargetSectionLabel(item.target, messages)
  return {
    visible: messages.encounterCompletionGoTo.replace('{section}', section),
    aria: messages.encounterCompletionGoToAria
      .replace('{section}', section)
      .replace('{item}', encounterCompletionItemLabel(item.code, locale)),
  }
}

export function completionGoToLabel(item: EncounterCompletionItem, locale: WorkspaceLocale, messages: WorkspaceMessages): string {
  return completionGoToLabels(item, locale, messages).aria
}

type ExternalDocument = typeof externalDocumentsSchema._output.documents[number]

type ReviewRow = {
  label: string
  value: string
  complete: boolean
  item?: EncounterCompletionItem
}

export function EncounterCompletionChecklist({ completion, detail, documents, locale, medicationConclusionAction, messages, onNavigate }: {
  completion: EncounterCompletionPreview
  detail?: DoctorCaseDetail | undefined
  documents?: readonly ExternalDocument[] | undefined
  locale: WorkspaceLocale
  medicationConclusionAction?: {
    readonly label: string
    readonly onSubmit: () => void
    readonly pending: boolean
  } | undefined
  messages: WorkspaceMessages
  onNavigate?: (target: EncounterCompletionTarget) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const rows: ReviewRow[] = []
  const primary = detail?.diagnosis?.confirmation?.entries.find(entry => entry.role === 'primary')
  const record = detail?.clinicalDocument?.signed.toSorted((a, b) => b.revisionNumber - a.revisionNumber)[0]
  const medication = detail?.medicationConclusion
  const reports = completion.reports ?? []
  const unread = reports.filter(report => report.status === '待查看').length
  const append = (code: EncounterCompletionItem['code'], label: string, value?: string) => {
    const item = completion.items.find(candidate => candidate.code === code)
    if (!item) return
    const complete = item.status === 'complete'
    rows.push({ label, item, complete, value: value ?? item.statusText })
  }
  const complete = (code: EncounterCompletionItem['code']) =>
    completion.items.some(item => item.code === code && item.status === 'complete')
  const primaryVerified = primary?.verificationStatus === undefined || primary.verificationStatus === 'confirmed'
  append('primary-diagnosis-confirmed', zh ? '主诊断' : 'Primary diagnosis',
    primary && complete('primary-diagnosis-confirmed')
      ? primaryVerified
        ? `${primary.display} ${primary.code} · ${zh ? '已确认' : 'Confirmed'}`
        : `${primary.display} ${primary.code} · ${zh ? '初步/观察（无用药路径可完诊）' : 'Provisional/observation (eligible without medication)'}`
      : undefined)
  append('clinical-document-signed', zh ? '门诊病历' : 'Record',
    record && complete('clinical-document-signed')
      ? [zh ? `第 ${record.revisionNumber} 版` : `v${record.revisionNumber}`,
          complete('disposition-complete') && complete('follow-up-complete')
            ? (zh ? '处置、随访已完善' : 'Plan and follow-up recorded') : undefined].filter(Boolean).join(' · ')
      : undefined)
  const activePrescriptions = (medication?.prescriptions ?? []).filter(isActiveOutpatientPrescription)
  append('medication-conclusion-recorded', zh ? '用药结论' : 'Medication plan',
    medication?.noMedication ? messages.noMedicationMode
      : complete('medication-conclusion-recorded') && activePrescriptions.length > 0
        ? `${messages.prescriptionNumber} ${activePrescriptions.map(rx => rx.number).join(zh ? '、' : ', ')}` : undefined)
  if (detail) {
    const label = zh ? '外院资料' : 'External records'
    const current = documents?.filter(doc => !doc.hasSupplement)
    const value = current?.map(doc => {
      const status = doc.accepted?.length ? (zh ? '已采信' : 'Accepted')
        : doc.verifiedByMe ? (zh ? '已核验' : 'Verified') : (zh ? '待核验' : 'Unverified')
      return `${doc.title ?? label} ${zh ? `第 ${doc.edition ?? doc.version} 版` : `v${doc.edition ?? doc.version}`} · ${status}`
    }).join('\n')
    rows.push({ label, complete: current !== undefined && current.every(doc => doc.verifiedByMe || doc.accepted?.length),
      value: documents === undefined ? '—' : value || (zh ? '无' : 'None') })
  }
  const reviewed = reports.filter(report => report.status === '已复核').length
  append('required-reports-acknowledged', zh ? '报告' : 'Reports', reports.length === 0 ? undefined
    : unread ? (zh ? `${unread} 份未查看` : `${unread} unread`)
    : zh ? `已复核 ${reviewed}/${reports.length}` : `Reviewed ${reviewed}/${reports.length}`)
  for (const item of completion.items) {
    if (rows.some(row => row.item === item) || (detail && item.status === 'complete')) continue
    append(item.code, encounterCompletionItemLabel(item.code, locale))
  }
  return <ul aria-label={zh ? '完诊条件' : 'Completion criteria'} className="divide-y rounded-lg border">
    {rows.map(({ item, label, value, complete }) => {
      const goTo = !complete && item && onNavigate && (item.code !== 'required-reports-acknowledged' || !unread)
        ? completionGoToLabels(item, locale, messages) : undefined
      const showConfirmNoMed = !complete
        && item?.code === 'medication-conclusion-recorded'
        && medicationConclusionAction !== undefined
      return <li key={item?.code ?? 'external'} className="flex min-w-0 items-center gap-3 px-3 py-2 text-sm">
        {complete
          ? <CheckCircleIcon aria-label={zh ? '已完成' : 'Complete'} className="size-4 shrink-0 text-success" />
          : <CircleAlertIcon aria-label={zh ? '待处理' : 'Pending'} className="size-4 shrink-0 text-warning" />}
        <span className="w-16 shrink-0 sm:w-28 text-muted-foreground">{label}</span>
        <span className="min-w-0 flex-1 whitespace-pre-line break-words">{value}</span>
        {showConfirmNoMed ? (
          <Button
            data-agent-confirm={medicationConclusionAction.label}
            disabled={medicationConclusionAction.pending}
            onClick={medicationConclusionAction.onSubmit}
            size="xs"
            type="button"
          >
            {medicationConclusionAction.pending ? (zh ? '确认中…' : 'Confirming…') : medicationConclusionAction.label}
          </Button>
        ) : null}
        {goTo && item && <Button aria-label={goTo.aria} onClick={() => onNavigate?.(item.target)} size="xs" type="button" variant="outline">
          {goTo.visible}
        </Button>}
      </li>
    })}
  </ul>
}
