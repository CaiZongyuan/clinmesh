import type { EncounterCompletionPreview, EncounterCompletionTarget } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { useEffect, useRef } from 'react'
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
  const confirm = useRef<HTMLButtonElement>(null)
  const zh = locale === 'zh-CN'
  const incomplete = preview.items.filter(item => item.status === 'incomplete')
  const first = incomplete[0]
  const canComplete = basisCurrent && preview.canComplete
  useEffect(() => { if (canComplete) confirm.current?.focus() }, [canComplete])
  return <section aria-label={zh ? '完诊操作' : 'Encounter completion action'} className="flex flex-col gap-2">
    <section aria-label={messages.encounterCompletionChecklist} className="max-h-[30vh] overflow-y-auto">
      <EncounterCompletionChecklist completion={preview} locale={locale} messages={messages} onNavigate={onNavigate} />
    </section>
    <ClinicalQualityBanner error={action.error} locale={locale} onSubmitOverride={override => action.onSubmit(override)} pending={!canComplete || action.pending} />
    <WorkspaceActionBar tone="confirm" busy={canComplete && action.pending ? messages.completingEncounter : undefined}
      summary={`${zh ? '完诊' : 'Complete'} ${preview.items.length - incomplete.length}/${preview.items.length}`}
      reason={action.error !== null ? getWorkspaceErrorMessage(action.error, messages)
        : !basisCurrent ? (zh ? '完诊条件已变化，请重新核对。' : 'Completion requirements changed. Review them again.')
            : canComplete ? messages.confirmEncounterCompletionDescription
              : incomplete.length === 0 ? (zh ? '暂不能完诊，请重新核对当前病例。' : 'This encounter cannot be completed yet. Review the current case.')
              : <span className="truncate font-medium text-warning">{`⚠ ${zh ? `还差 ${incomplete.length} 项才能完诊：` : 'Required: '}${incomplete.map(item => encounterCompletionItemLabel(item.code, locale)).join(zh ? '、' : ', ')}`}</span>}
      action={canComplete ? <>
        <Button disabled={action.pending} onClick={onBack} size="sm" type="button" variant="outline">{zh ? '返回' : 'Back'}</Button>
        <Button data-agent-confirm={messages.confirmEncounterCompletion} ref={confirm} disabled={action.pending} onClick={() => action.onSubmit()} size="sm" type="button">
          {messages.confirmEncounterCompletion}
        </Button>
      </> : first === undefined ? <Button onClick={onBack} size="sm" type="button" variant="outline">{zh ? '返回核对' : 'Review again'}</Button> : <>
        <Button onClick={onBack} size="sm" type="button" variant="outline">{zh ? '返回' : 'Back'}</Button>
        <Button onClick={() => onNavigate(first.target)} size="sm" type="button">
          {zh ? `前往${encounterCompletionTargetSectionLabel(first.target, messages)}`
            : `Go to ${encounterCompletionTargetSectionLabel(first.target, messages)}`}
        </Button>
      </>} />
  </section>
}
