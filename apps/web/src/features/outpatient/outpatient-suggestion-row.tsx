import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import type { ChangesetAgentDraftEntry } from '@clinmesh/contracts/clinical-proposal'
import { Button } from '@clinmesh/ui/components/button'
import { SparklesIcon, XIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ClinicalFieldIssueList, type InlineFieldIssue } from '../clinical-proposal/index.ts'

export function OutpatientSuggestionRow({
  draft, action, issues, locale, disabled, pending, onAdopt, onDismiss, children,
}: {
  readonly draft: ChangesetAgentDraftEntry
  readonly action: string
  readonly issues: readonly InlineFieldIssue[]
  readonly locale: WorkspaceLocale
  readonly disabled: boolean
  readonly pending: boolean
  readonly onAdopt: (confirmStale: boolean) => void
  readonly onDismiss: () => void
  readonly children: ReactNode
}) {
  const zh = locale === 'zh-CN'
  const citation = useOutpatientChangeset()?.adviceCitations?.get(draft.draftId)
  const rationale = draft.rationale?.trim()
  const packSource = rationale?.match(/^[^\s@]+@[^\s#]+#[^\s]+/)
  const evidence = packSource
    ? (citation ?? (zh ? '专病包建议' : 'Disease pack advice')) + rationale!.slice(packSource[0].length)
    : rationale || [
    ...draft.sourceReferences.map(source => `${source.reference} v${source.versionId}`),
    ...(draft.reportedFactReferences ?? []).map(source => `${source.sourceReference} v${source.sourceVersion}`),
  ].join(' · ')
  return (
    <div className="flex min-w-0 items-center gap-2.5 rounded-md bg-muted px-3 py-2 text-sm"
      data-changeset-field={draft.fieldPath} data-changeset-row-mode="agent-add">
      <SparklesIcon className="size-3.5 shrink-0 text-info" aria-hidden="true" />
      <div className="min-w-0 flex-1 break-words">
        {children}
        {evidence ? <p data-source={packSource?.[0]} className="mt-0.5 text-xs text-muted-foreground">{zh ? '依据' : 'Evidence'} {evidence}</p> : null}
        <ClinicalFieldIssueList issues={issues} locale={locale} stale={draft.stale} />
      </div>
      {disabled ? null : (
        <div className="flex shrink-0 items-center gap-1">
          <Button agentResponsibility disabled={pending || draft.precheck.issues.some(issue => issue.code === 'CHANGESET_PAYLOAD_SCHEMA_INVALID')} onClick={() => onAdopt(draft.stale)} size="xs" type="button" variant="outline">
            {draft.stale ? (zh ? '核对并采纳' : 'Verify and adopt') : action}
          </Button>
          <Button agentResponsibility aria-label={zh ? '忽略' : 'Ignore'} disabled={pending} onClick={onDismiss} size="xs" type="button" variant="ghost">
            <XIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </Button>
        </div>
      )}
    </div>
  )
}
