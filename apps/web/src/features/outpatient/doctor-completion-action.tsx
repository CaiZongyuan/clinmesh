import type { EncounterCompletionPreview, EncounterCompletionTarget } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogTitle } from '@clinmesh/ui/components/dialog'
import { FileSignatureIcon } from 'lucide-react'
import { reportStatusLabel } from '../../shell/outpatient-report-records.ts'
import { ClinicalQualityBanner } from '../cds/index.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import type { WorkspaceLocale, WorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { EncounterCompletionChecklist, encounterCompletionTargetSectionLabel } from './completion-checklist.tsx'
import type { EncounterCompletionAction } from './doctor-case-support.tsx'

export function DoctorCompletionActionBar({ action, basisCurrent, confirmNoMedicationAction, detail, documents, locale, messages, onBack, onNavigate, onRead, preview }: {
  action: Pick<EncounterCompletionAction, 'error' | 'onSubmit' | 'pending'>
  basisCurrent: boolean
  confirmNoMedicationAction?: {
    readonly error: Error | null
    readonly onSubmit: () => void
    readonly pending: boolean
  } | undefined
  detail?: React.ComponentProps<typeof EncounterCompletionChecklist>['detail']
  documents?: React.ComponentProps<typeof EncounterCompletionChecklist>['documents']
  locale: WorkspaceLocale
  messages: WorkspaceMessages
  onRead?: (reportId: string) => void
  onBack(): void
  onNavigate(target: EncounterCompletionTarget): void
  preview: EncounterCompletionPreview
}) {
  const zh = locale === 'zh-CN'
  const incomplete = preview.items.filter(item => item.status === 'incomplete')
  const reports = preview.reports ?? []
  const unread = reports.find(item => item.status === '待查看')
  const first = incomplete[0]
  const canComplete = basisCurrent && preview.canComplete
  const blocked = !canComplete && !first && !unread
  const read = (id: string) => onRead ? onRead(id) : onNavigate('laboratory')
  const signLabel = zh ? '签署并完诊' : 'Sign and complete visit'
  const confirmNoMedLabel = zh ? '确认无需用药' : 'Confirm no medication'
  const modalPending = action.pending || confirmNoMedicationAction?.pending === true
  const medicationConclusionAction = basisCurrent
    && preview.canConfirmNoMedication === true
    && confirmNoMedicationAction !== undefined
    ? {
        label: confirmNoMedLabel,
        onSubmit: confirmNoMedicationAction.onSubmit,
        pending: confirmNoMedicationAction.pending || action.pending,
      }
    : undefined
  return <Dialog open pending={modalPending} onOpenChange={open => { if (!open) onBack() }}>
    <DialogContent className="flex max-h-[90svh] flex-col gap-3 overflow-hidden sm:max-w-[35rem]">
      <DialogTitle>{zh ? '完诊核对' : 'Review visit'}</DialogTitle>
      <section aria-label={zh ? '完诊操作' : 'Encounter completion action'} className="flex min-h-0 flex-col gap-2">
        <section aria-label={messages.encounterCompletionChecklist} className="min-h-0 overflow-y-auto">
          <EncounterCompletionChecklist completion={preview} detail={detail} documents={documents} locale={locale} medicationConclusionAction={medicationConclusionAction} messages={messages} onNavigate={onNavigate} />
          {(['待查看', '已查看待复核', '已复核'] as const).map(status => {
            const group = reports.filter(report => report.status === status)
            if (!group.length) return null
            return <section key={status} aria-label={reportStatusLabel(status, locale)}>
            <h3 className="mt-3 mb-1.5 text-xs font-semibold text-muted-foreground">
              {reportStatusLabel(status, locale)}
              {status === '已查看待复核' && <span className="ml-2 text-info">{zh ? '本次签署一并复核' : 'Review with this signature'}</span>}
            </h3>
            <ul className="divide-y rounded-lg border">
              {group.map(report => <li key={report.reportId} className="flex items-center gap-2 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1 break-words font-medium">{report.name}
                  <span className="ml-2 inline-block text-xs font-normal text-muted-foreground">{zh ? `第 ${report.revision} 版` : `v${report.revision}`}</span>
                </span>
                <Button size="sm" variant="outline" onClick={() => read(report.reportId)}>
                  {status === '待查看' ? (zh ? '阅读' : 'Read') : (zh ? '回看' : 'Reopen')}
                  <span className="sr-only"> {report.name}</span>
                </Button>
              </li>)}
            </ul>
            </section>
          })}
        </section>
        <ClinicalQualityBanner error={action.error} locale={locale} onSubmitOverride={override => action.onSubmit(override)} pending={!canComplete || action.pending} />
        {action.error !== null && <p role="alert">{getWorkspaceErrorMessage(action.error, messages)}</p>}
        {confirmNoMedicationAction?.error != null && <p role="alert">{getWorkspaceErrorMessage(confirmNoMedicationAction.error, messages)}</p>}
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t pt-3">
          <span className="mr-auto min-w-0 text-xs text-muted-foreground">
            {!basisCurrent ? (zh ? '完诊条件已变化，请重新核对。' : 'Review the changed conditions.')
              : blocked ? (zh ? '暂不能完诊，请重新核对当前病例。' : 'This encounter cannot be completed yet. Review the current case.')
              : null}
          </span>
          <Button disabled={modalPending} onClick={onBack} size="sm" type="button" variant="outline">
            {blocked ? (zh ? '返回核对' : 'Review again') : (zh ? '返回' : 'Back')}
          </Button>
          {unread ? <Button className="h-auto min-w-0 shrink border-dashed py-1.5 whitespace-normal break-all" variant="outline" size="sm" onClick={() => read(unread.reportId)}>
            {zh ? `还差：查看${unread.name}` : `Read ${unread.name}`}
          </Button> : canComplete ? (
            <Button data-agent-confirm={signLabel} disabled={action.pending} onClick={() => action.onSubmit()} size="sm" type="button">
              <FileSignatureIcon aria-hidden="true" data-icon="inline-start" />{action.pending ? messages.completingEncounter : signLabel}
            </Button>
          ) : first && <Button onClick={() => onNavigate(first.target)} size="sm" type="button" variant="outline">
            {zh ? `前往${encounterCompletionTargetSectionLabel(first.target, messages)}` : `Go to ${encounterCompletionTargetSectionLabel(first.target, messages)}`}
          </Button>}
        </footer>
      </section>
    </DialogContent>
  </Dialog>
}
