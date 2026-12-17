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

export function DoctorCompletionActionBar({ action, basisCurrent, locale, messages, onBack, onNavigate, onRead, preview }: {
  action: Pick<EncounterCompletionAction, 'error' | 'onSubmit' | 'pending'>
  basisCurrent: boolean
  locale: WorkspaceLocale
  messages: WorkspaceMessages
  onRead?: (reportId: string) => void
  onBack(): void
  onNavigate(target: EncounterCompletionTarget): void
  preview: EncounterCompletionPreview
}) {
  const zh = locale === 'zh-CN'
  const incomplete = preview.items.filter(item => item.status === 'incomplete')
  const reports = preview.reports?.filter(item => item.status !== '已复核') ?? []
  const unread = reports.find(item => item.status === '待查看')
  const first = incomplete[0]
  const canComplete = basisCurrent && preview.canComplete
  const blocked = !canComplete && !first && !unread
  const read = (id: string) => onRead ? onRead(id) : onNavigate('laboratory')
  const signLabel = zh ? '签署并完诊' : 'Sign and complete visit'
  return <Dialog open pending={action.pending} onOpenChange={open => { if (!open) onBack() }}>
    <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-xl">
      <DialogTitle>{zh ? '完诊核对' : 'Review visit'}</DialogTitle>
      <section aria-label={zh ? '完诊操作' : 'Encounter completion action'} className="flex flex-col gap-2">
        <section aria-label={messages.encounterCompletionChecklist} className="max-h-[65svh] overflow-y-auto">
          <EncounterCompletionChecklist completion={preview} locale={locale} messages={messages} onNavigate={onNavigate} />
          {reports.length > 0 && <>
            <h3 className="mt-4 mb-2 text-sm font-medium">{zh ? '本次签署一并复核' : 'Review with this signature'}</h3>
            <ul className="divide-y">
              {reports.map(report => <li key={report.reportId} className="flex items-center gap-3 py-2 text-sm">
                <span className="min-w-0 flex-1 break-words font-medium">{report.name}
                  <span className="block text-xs font-normal text-muted-foreground">{zh ? `第 ${report.revision} 版` : `v${report.revision}`}</span>
                </span>
                <span className={report.status === '待查看' ? 'text-warning' : 'text-info'}>{reportStatusLabel(report.status, locale)}</span>
                {report.status === '待查看' && <Button size="sm" variant="outline" onClick={() => read(report.reportId)}>{zh ? '阅读' : 'Read'}</Button>}
              </li>)}
            </ul>
          </>}
        </section>
        <ClinicalQualityBanner error={action.error} locale={locale} onSubmitOverride={override => action.onSubmit(override)} pending={!canComplete || action.pending} />
        {action.error !== null && <p role="alert">{getWorkspaceErrorMessage(action.error, messages)}</p>}
        <footer className="flex flex-wrap items-center gap-2 border-t pt-3">
          <span className="mr-auto text-xs text-muted-foreground">
            {!basisCurrent ? (zh ? '完诊条件已变化，请重新核对。' : 'Review the changed conditions.')
              : blocked ? (zh ? '暂不能完诊，请重新核对当前病例。' : 'This encounter cannot be completed yet. Review the current case.')
              : zh ? (preview.reports?.length ? '完诊后病例转为只读' : '本次门诊结束后，病例转为只读。') : messages.confirmEncounterCompletionDescription}
          </span>
          <Button disabled={action.pending} onClick={onBack} size="sm" type="button" variant="outline">
            {blocked ? (zh ? '返回核对' : 'Review again') : (zh ? '返回' : 'Back')}
          </Button>
          {unread ? <Button className="border-dashed" variant="outline" size="sm" onClick={() => read(unread.reportId)}>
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
