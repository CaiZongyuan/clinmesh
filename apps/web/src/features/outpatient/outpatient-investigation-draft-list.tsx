import type {
  ChangesetAgentDraftEntry,
  ChangesetSignPreviewGroupResult,
  ClinicalChangesetGroupView,
  ClinicalChangesetInvestigationKind,
} from '@clinmesh/contracts/clinical-proposal'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { CircleAlertIcon, Trash2Icon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  CommittedRowRemoval,
  InlineDraftListRow,
  SectionDraftToolbar,
  extractRowIssues,
  filterSafeAgentDrafts,
  latestTurnIdInGroup,
} from '../clinical-proposal/index.ts'

import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { OutpatientSuggestionRow } from './outpatient-suggestion-row.tsx'

export interface InvestigationAdoptedRowDisplay {
  readonly rowId: string
  readonly title: string
  readonly subtitle?: string | undefined
  readonly extra?: ReactNode
}

export interface InvestigationAgentRowDisplay {
  readonly draft: ChangesetAgentDraftEntry
  readonly rowId: string
  readonly title: string
  readonly subtitle?: string | undefined
  readonly extra?: ReactNode
}

/**
 * 门诊四类检查（检验／功能检查／放射／病理）共享单轨待签批列表：
 * - 展示已采纳待签批行与助手原位草稿行（浅灰底显示依据，支持逐行加入／忽略与区块全部加入／撤销本轮）；
 * - 仅在存在硬性拦截、软性提示或资料过期时标示，预检通过不显示任何状态标签；
 * - 所有写入直接经 `clinical-changeset.edit` 落库，签批统一在底部签批栏完成。
 */
export function OutpatientInvestigationDraftList({
  investigationKind,
  group,
  previewGroup,
  adoptedRows,
  agentAddRows,
  locale,
  readOnly,
  pending = false,
  errorMessage,
  headerActions,
  footerContent,
  emptyText,
  regionLabel,
  onRemoveAdoptedRow,
  onDiscardAllAdopted,
  onAdoptDraft,
  onDismissDraft,
  onUndoTurn,
}: {
  readonly investigationKind: ClinicalChangesetInvestigationKind
  readonly group: ClinicalChangesetGroupView | undefined
  readonly previewGroup?: ChangesetSignPreviewGroupResult | undefined
  readonly adoptedRows: readonly InvestigationAdoptedRowDisplay[]
  readonly agentAddRows: readonly InvestigationAgentRowDisplay[]
  readonly locale: WorkspaceLocale
  readonly readOnly: boolean
  readonly pending?: boolean | undefined
  readonly errorMessage?: string | null | undefined
  readonly headerActions?: ReactNode
  readonly footerContent?: ReactNode
  readonly emptyText: string
  readonly regionLabel: string
  readonly onRemoveAdoptedRow: (rowId: string) => void
  readonly onDiscardAllAdopted?: (() => void) | undefined
  readonly onAdoptDraft: (draft: ChangesetAgentDraftEntry, confirmStale: boolean) => void
  readonly onDismissDraft: (draftId: string) => void
  readonly onUndoTurn: (turnId: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const mutation = useOutpatientChangeset()?.controller.adoptMutation
  const adoptionError = group && mutation?.variables?.groupId === group.groupId ? mutation.error?.message : undefined
  const safeDrafts = group === undefined ? [] : filterSafeAgentDrafts(group.groupKind, group.agentDrafts)
  const incomplete = safeDrafts.filter(draft => draft.precheck.status === 'blocked'
    || (draft.kind === 'list-add' && !agentAddRows.some(row => row.draft.draftId === draft.draftId)))
  const available = safeDrafts.filter(draft => !incomplete.includes(draft))
  const eligible = available.filter(draft => !draft.stale && !draft.committedRow)
  const visibleRows = agentAddRows.filter(row => available.some(draft => draft.draftId === row.draft.draftId))
  const latestTurnId = latestTurnIdInGroup(group)

  const expiredRemovals = available.filter(draft => draft.kind === 'list-remove' && draft.committedRow)
  const removeDraftByRowId = new Map<string, ChangesetAgentDraftEntry>()
  for (const draft of available) {
    if (draft.kind === 'list-remove' && !draft.committedRow && draft.rowId !== undefined) {
      removeDraftByRowId.set(draft.rowId, draft)
    }
  }

  return (
    <section
      aria-label={regionLabel}
      className="flex min-w-0 flex-col gap-2.5"
      data-changeset-investigation={investigationKind}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {headerActions}
          {!readOnly && adoptedRows.length > 0 && onDiscardAllAdopted !== undefined ? (
            <Button data-agent-responsibility=""
              disabled={pending}
              onClick={onDiscardAllAdopted}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon aria-hidden="true" data-icon="inline-start" />
              {zh ? '清空待签批' : 'Clear pending'}
            </Button>
          ) : null}
        </div>
        {readOnly ? null : (
          <SectionDraftToolbar
            adoptAllLabel={eligible.every(draft => draft.kind === 'list-add') ? (zh ? '全部加入' : 'Add all') : (zh ? '全部采纳' : 'Adopt all')}
            disabled={readOnly}
            hasNonStaleDrafts={eligible.length > 0}
            latestTurnId={latestTurnId}
            locale={locale}
            onAdoptAll={() => {
              if (group && eligible.length) mutation?.mutate({
                scope: 'section', groupId: group.groupId,
                ...(eligible.length === group.agentDrafts.length ? {} : { draftIds: eligible.map(draft => draft.draftId) }),
              })
            }}
            onUndoTurn={onUndoTurn}
            pending={pending}
            unadoptedCount={eligible.length}
          />
        )}
      </div>

      {errorMessage || adoptionError ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '待签批变更未保存' : 'Changeset update failed'}</AlertTitle>
          <AlertDescription>{errorMessage || adoptionError}</AlertDescription>
        </Alert>
      ) : null}

      {incomplete.map(draft => (
        <div className="flex items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm" key={draft.draftId}>
          <span className="min-w-0 flex-1 break-words">{draft.rationale || draft.rowId}</span>
          <span className="text-warning">{draft.precheck.issues.find(issue => issue.severity === 'hard-block')?.message
            ?? (zh ? '待补选项目或指征' : 'Select item or indication')}</span>
          {!readOnly && <Button agentResponsibility disabled={pending} onClick={() => onDismissDraft(draft.draftId)}
            type="button" size="xs" variant="ghost">{zh ? '忽略' : 'Ignore'}</Button>}
        </div>
      ))}
      {incomplete.length === 0 && expiredRemovals.length === 0 && adoptedRows.length === 0 && visibleRows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{emptyText}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {expiredRemovals.map(draft => (
            <CommittedRowRemoval
              key={draft.draftId} draft={draft} locale={locale} disabled={readOnly}
              pending={pending} onDismiss={onDismissDraft}
            />
          ))}
          {adoptedRows.map((row) => {
            const removeDraft = removeDraftByRowId.get(row.rowId)
            const issues = extractRowIssues({
              rowId: row.rowId,
              draft: removeDraft,
              previewGroup,
            })
            return (
              <InlineDraftListRow
                actions={
                  !readOnly && removeDraft === undefined ? (
                    <Button
                      agentResponsibility
                      aria-label={`${zh ? '移除' : 'Remove'} ${row.title}`}
                      disabled={pending}
                      onClick={() => onRemoveAdoptedRow(row.rowId)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {zh ? '移除' : 'Remove'}
                    </Button>
                  ) : null
                }
                disabled={readOnly}
                fieldPath={`investigation.items[${row.rowId}]`}
                issues={issues}
                key={row.rowId}
                locale={locale}
                mode={removeDraft === undefined ? 'adopted' : 'agent-remove'}
                onAdopt={removeDraft === undefined ? undefined : confirmStale => onAdoptDraft(removeDraft, confirmStale)}
                onDismiss={removeDraft === undefined ? undefined : () => onDismissDraft(removeDraft.draftId)}
                pending={pending}
                stale={removeDraft?.stale ?? false}
              >
                <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                  <span className="font-medium text-foreground break-words">{row.title}</span>
                  {row.subtitle ? (
                    <span className="text-xs text-muted-foreground break-words">{row.subtitle}</span>
                  ) : null}
                  {row.extra}
                </div>
              </InlineDraftListRow>
            )
          })}

          {visibleRows.map((row) => {
            const issues = extractRowIssues({
              rowId: row.rowId,
              draft: row.draft,
              previewGroup,
            })
            return (
              <OutpatientSuggestionRow
                disabled={readOnly}
                draft={row.draft}
                action={zh ? '加入' : 'Add'}
                issues={issues}
                key={row.draft.draftId}
                locale={locale}
                onAdopt={confirmStale => onAdoptDraft(row.draft, confirmStale)}
                onDismiss={() => onDismissDraft(row.draft.draftId)}
                pending={pending}
              >
                <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                  <span className="font-medium text-foreground break-words">{row.title}</span>
                  {row.subtitle ? (
                    <span className="text-xs text-muted-foreground break-words">{row.subtitle}</span>
                  ) : null}
                  {row.extra}
                </div>
              </OutpatientSuggestionRow>
            )
          })}
        </div>
      )}
      {footerContent}
    </section>
  )
}
