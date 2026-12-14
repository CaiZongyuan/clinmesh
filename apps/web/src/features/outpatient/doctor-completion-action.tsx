import type { EncounterCompletionPreview, EncounterCompletionTarget } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogTitle } from '@clinmesh/ui/components/dialog'
import { FileSignatureIcon } from 'lucide-react'
import { WorkspaceActionBar } from '../../shell/workspace-card-layout.tsx'
import { ClinicalQualityBanner } from '../cds/index.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import type { WorkspaceLocale, WorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { EncounterCompletionChecklist, encounterCompletionItemLabel, encounterCompletionTargetSectionLabel } from './completion-checklist.tsx'
import type { EncounterCompletionAction } from './doctor-case-support.tsx'

export function DoctorCompletionActionBar({ action, basisCurrent, locale, messages, onBack, onNavigate, preview }: {
  action: Pick<EncounterCompletionAction, 'error' | 'onSubmit' | 'pending'>
  basisCurrent: boolean
  locale: WorkspaceLocale
  messages: WorkspaceMessages
  onBack(): void
  onNavigate(target: EncounterCompletionTarget): void
  preview: EncounterCompletionPreview
}) {
  const zh = locale === 'zh-CN'
  const incomplete = preview.items.filter(item => item.status === 'incomplete')
  const first = incomplete[0]
  const canComplete = basisCurrent && preview.canComplete
  const signLabel = zh ? '签署并完诊' : 'Sign and complete visit'
  return <Dialog open pending={action.pending} onOpenChange={open => { if (!open) onBack() }}>
    <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-xl">
      <DialogTitle>{zh ? '完诊核对' : 'Review visit'}</DialogTitle>
      <section aria-label={zh ? '完诊操作' : 'Encounter completion action'} className="flex flex-col gap-2">
        <section aria-label={messages.encounterCompletionChecklist} className="max-h-[50svh] overflow-y-auto">
          <EncounterCompletionChecklist completion={preview} locale={locale} messages={messages} onNavigate={onNavigate} />
        </section>
        <ClinicalQualityBanner error={action.error} locale={locale} onSubmitOverride={override => action.onSubmit(override)} pending={!canComplete || action.pending} />
        <WorkspaceActionBar tone="confirm" busy={canComplete && action.pending ? messages.completingEncounter : undefined}
          summary={`${zh ? '完诊核对' : 'Complete'} ${preview.items.length - incomplete.length}/${preview.items.length}`}
          reason={action.error !== null ? getWorkspaceErrorMessage(action.error, messages)
            : !basisCurrent ? (zh ? '完诊条件已变化，请重新核对。' : 'Completion requirements changed. Review them again.')
                : canComplete ? (zh ? '本次门诊结束后，病例转为只读。' : messages.confirmEncounterCompletionDescription)
                  : incomplete.length === 0 ? (zh ? '暂不能完诊，请重新核对当前病例。' : 'This encounter cannot be completed yet. Review the current case.')
                  : <span className="truncate font-medium text-warning">{`⚠ ${zh ? `还差 ${incomplete.length} 项才能完诊：` : 'Required: '}${incomplete.map(item => encounterCompletionItemLabel(item.code, locale)).join(zh ? '、' : ', ')}`}</span>}
          action={canComplete ? <>
            <Button disabled={action.pending} onClick={onBack} size="sm" type="button" variant="outline">{zh ? '返回' : 'Back'}</Button>
            <Button data-agent-confirm={signLabel} disabled={action.pending} onClick={() => action.onSubmit()} size="sm" type="button">
              <FileSignatureIcon aria-hidden="true" data-icon="inline-start" />{signLabel}
            </Button>
          </> : first === undefined ? <Button onClick={onBack} size="sm" type="button" variant="outline">{zh ? '返回核对' : 'Review again'}</Button> : <>
            <Button onClick={onBack} size="sm" type="button" variant="outline">{zh ? '返回' : 'Back'}</Button>
            <Button onClick={() => onNavigate(first.target)} size="sm" type="button">
              {zh ? `前往${encounterCompletionTargetSectionLabel(first.target, messages)}`
                : `Go to ${encounterCompletionTargetSectionLabel(first.target, messages)}`}
            </Button>
          </>} />
      </section>
    </DialogContent>
  </Dialog>
}
