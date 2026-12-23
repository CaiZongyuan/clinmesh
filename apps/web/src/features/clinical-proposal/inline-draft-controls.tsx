import type {
  ChangesetAgentDraftEntry,
  PhysicalExamMeasurementItem,
} from '@clinmesh/contracts/clinical-proposal'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  AlertTriangleIcon,
  CheckCheckIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockAlertIcon,
  RotateCcwIcon,
  XIcon,
} from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { hasInvalidDraftPayload, type InlineFieldIssue, type ScalarFieldDraftResolution } from './merge-layer.ts'

const STALE_DRAFT_LABEL_ZH = '资料已更新，请核对'
const STALE_DRAFT_LABEL_EN = 'Patient data updated; please verify'

export function staleDraftLabel(locale: WorkspaceLocale): string {
  return locale === 'zh-CN' ? STALE_DRAFT_LABEL_ZH : STALE_DRAFT_LABEL_EN
}

export function ClinicalFieldIssueList({
  issues,
  stale = false,
  locale,
}: {
  readonly issues: readonly InlineFieldIssue[]
  readonly stale?: boolean | undefined
  readonly locale: WorkspaceLocale
}): React.JSX.Element | null {
  if (!stale && issues.length === 0) return null
  return (
    <div className="mt-1 flex flex-col gap-1">
      {stale ? (
        <p
          className="inline-flex items-center gap-1 text-xs font-medium text-warning"
          data-changeset-stale="true"
        >
          <ClockAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{staleDraftLabel(locale)}</span>
        </p>
      ) : null}
      {issues.map((issue, index) => (
        <p
          className={cn(
            'inline-flex items-start gap-1 text-xs',
            issue.severity === 'hard-block' ? 'font-medium text-destructive' : 'text-warning',
          )}
          data-changeset-issue={issue.severity}
          key={`${issue.code}-${index}`}
        >
          {issue.severity === 'hard-block' ? (
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          ) : (
            <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          )}
          <span className="min-w-0 break-words">{issue.message}</span>
        </p>
      ))}
    </div>
  )
}

/**
 * 区块顶部草稿工具条：仅在该区块存在未采纳助手草稿时显示「全部采纳 / 撤销本轮」。
 */
export function SectionDraftToolbar({
  adoptAllLabel,
  unadoptedCount,
  hasNonStaleDrafts,
  latestTurnId,
  disabled = false,
  pending = false,
  locale,
  onAdoptAll,
  onUndoTurn,
}: {
  readonly adoptAllLabel?: string
  readonly unadoptedCount: number
  readonly hasNonStaleDrafts: boolean
  readonly latestTurnId: string | undefined
  readonly disabled?: boolean | undefined
  readonly pending?: boolean | undefined
  readonly locale: WorkspaceLocale
  readonly onAdoptAll: () => void
  readonly onUndoTurn: (turnId: string) => void
}): React.JSX.Element | null {
  if (unadoptedCount <= 0) return null
  const zh = locale === 'zh-CN'
  return (
    <div
      className="flex flex-wrap items-center justify-end gap-1.5"
      data-testid="changeset-section-draft-toolbar"
    >
      <Button data-agent-responsibility=""
        disabled={disabled || pending || !hasNonStaleDrafts}
        onClick={onAdoptAll}
        size="xs"
        type="button"
        variant="outline"
      >
        <CheckCheckIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
        {adoptAllLabel ?? (zh ? '全部采纳' : 'Adopt all')}
      </Button>
      {latestTurnId !== undefined ? (
        <Button agentResponsibility
          disabled={disabled || pending}
          onClick={() => onUndoTurn(latestTurnId)}
          size="xs"
          type="button"
          variant="ghost"
        >
          <RotateCcwIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
          {zh ? '撤销本轮' : 'Undo turn'}
        </Button>
      ) : null}
    </div>
  )
}

/**
 * 标量字段原位草稿容器（B1）：
 * - 空字段由助手填写时：仅以语义 Token 淡色底 + 左侧细竖线区分（严禁逐字段贴文字标签），
 *   悬停或聚焦时显示采纳 / 丢弃（✓ ×）；
 * - 医生写过或采纳过的锁定字段不被覆盖，仅在底部显示单行「有补充建议 · 查看」，
 *   展开后对比并选择替换、追加或忽略（忽略后提示消失不留痕迹行）；
 * - 医生已写或已采纳的字段呈现原生样式，不留任何来源标签。
 */
export function InlineDraftFieldWrapper({
  fieldPath,
  resolution,
  currentDoctorValue,
  locale,
  disabled = false,
  pending = false,
  onAdoptFill,
  onDismissDraft,
  onReplaceWithSuggestion,
  onAppendSuggestion,
  allowAppend = true,
  inlineDiffStrip = false,
  children,
}: {
  readonly fieldPath: string
  readonly resolution: ScalarFieldDraftResolution
  readonly currentDoctorValue: string
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly pending?: boolean | undefined
  readonly onAdoptFill: (draft: ChangesetAgentDraftEntry, confirmStale: boolean) => void
  readonly onDismissDraft: (draftId: string) => void
  readonly onReplaceWithSuggestion: (draft: ChangesetAgentDraftEntry, nextValue: string, confirmStale?: true) => void
  readonly allowAppend?: boolean | undefined
  readonly inlineDiffStrip?: boolean | undefined
  readonly onAppendSuggestion: (draft: ChangesetAgentDraftEntry, nextValue: string, confirmStale?: true) => void
  readonly children: ReactNode
}): React.JSX.Element {
  const [comparisonOpen, setComparisonOpen] = useState(false)
  const lastAppend = useRef<{ draftId: string; value: string } | null>(null)
  const zh = locale === 'zh-CN'

  // 保持外层 <div> 与 {children} 在索引 0 处结构稳定，避免在 fill / suggestion / clean 切换时重挂输入控件导致失焦（B1）
  const isFill = resolution.mode === 'fill'
  const isSuggestion = resolution.mode === 'suggestion'
  const source = resolution.mode === 'none' ? undefined : resolution.draft.ambientSource
  const wrapperClassName = isFill
    ? 'group/draft relative flex min-w-0 flex-col rounded-r-md border-l-2 border-l-info bg-info/8 py-1.5 pl-2.5 pr-1.5 transition-colors'
    : isSuggestion
      ? 'flex min-w-0 flex-col gap-1'
      : 'flex min-w-0 flex-col'

  const appendedText = isSuggestion
    ? (currentDoctorValue.trim().length === 0
        ? resolution.suggestionText
        : `${currentDoctorValue.trimEnd()}\n${resolution.suggestionText}`)
    : ''

  return (
    <div
      className={wrapperClassName}
      data-changeset-draft-mode={isFill ? 'fill' : isSuggestion ? 'suggestion' : undefined}
      data-changeset-field={fieldPath}
    >
      {children}

      {source ? <details data-agent-hidden="" className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">{source.examLane ? (zh ? '口述查体' : 'Dictated exam') : (zh ? '听写原句' : 'Transcript')} · {zh ? `第 ${source.seq + 1} 句` : `Segment ${source.seq + 1}`} · {source.startMs}–{source.endMs} ms</summary>
        <blockquote className="whitespace-pre-wrap break-words text-foreground">{source.text}</blockquote>
        <p className="break-all">{zh ? '会话' : 'Session'} {source.sessionId} · {zh ? '版本' : 'Version'} {source.streamId}</p>
      </details> : null}

      {isFill && !disabled ? (
        <div
          className="absolute top-1 right-1 z-10 flex items-center gap-0.5 rounded-md border border-border/70 bg-card/95 p-0.5 opacity-0 shadow-xs transition-opacity group-focus-within/draft:opacity-100 group-hover/draft:opacity-100 focus-within:opacity-100"
          data-testid={`draft-field-actions-${fieldPath}`}
        >
          <Button data-agent-responsibility=""
            aria-label={resolution.stale ? (zh ? '核对并采纳' : 'Verify and adopt') : (zh ? '采纳' : 'Adopt')}
            disabled={pending || hasInvalidDraftPayload(resolution.draft)}
            onClick={() => onAdoptFill(resolution.draft, resolution.stale)}
            size="xs"
            title={resolution.stale ? (zh ? '核对并采纳' : 'Verify and adopt') : (zh ? '采纳' : 'Adopt')}
            type="button"
            variant="ghost"
          >
            <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
          </Button>
          <Button agentResponsibility
            aria-label={zh ? '丢弃' : 'Dismiss'}
            disabled={pending}
            onClick={() => onDismissDraft(resolution.draft.draftId)}
            size="xs"
            title={zh ? '丢弃' : 'Dismiss'}
            type="button"
            variant="ghost"
          >
            <XIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </Button>
        </div>
      ) : null}

      {isSuggestion && !disabled ? (
        <div className="flex flex-col gap-1.5">
          {!comparisonOpen ? (
            inlineDiffStrip ? (
              <div
                className="flex flex-col gap-1.5 rounded-md border border-info/30 border-l-2 border-l-info bg-info/5 px-2.5 py-1.5 text-xs"
                data-testid={`draft-suggestion-strip-${fieldPath}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-info">{zh ? '手改保护 · 增量建议' : 'Suggested update'}</span>
                      {resolution.stale ? (
                        <span className="text-warning" data-changeset-stale="true">
                          {staleDraftLabel(locale)}
                        </span>
                      ) : null}
                    </div>
                    <p className="line-clamp-2 whitespace-pre-wrap break-words text-foreground/85">
                      {resolution.suggestionText}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <Button agentResponsibility
                      disabled={pending}
                      onClick={() => {
                        lastAppend.current = null
                        if (resolution.stale) onReplaceWithSuggestion(resolution.draft, resolution.suggestionText, true)
                        else onReplaceWithSuggestion(resolution.draft, resolution.suggestionText)
                      }}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {resolution.stale ? (zh ? '核对并替换' : 'Verify and replace') : (zh ? '替换' : 'Replace')}
                    </Button>
                    {allowAppend ? <Button agentResponsibility
                      disabled={pending}
                      onClick={() => {
                        const draftId = resolution.draft.draftId
                        const retry = lastAppend.current?.draftId === draftId && lastAppend.current.value === currentDoctorValue
                        const value = retry ? currentDoctorValue : appendedText
                        lastAppend.current = { draftId, value }
                        if (resolution.stale) onAppendSuggestion(resolution.draft, value, true)
                        else onAppendSuggestion(resolution.draft, value)
                      }}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {resolution.stale ? (zh ? '核对并追加' : 'Verify and append') : (zh ? '追加' : 'Append')}
                    </Button> : null}
                    <Button
                      className="text-muted-foreground hover:text-foreground"
                      data-testid={`draft-suggestion-trigger-${fieldPath}`}
                      disabled={pending}
                      onClick={() => setComparisonOpen(true)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {zh ? '对比' : 'Compare'}
                    </Button>
                    <Button agentResponsibility
                      className="text-muted-foreground hover:text-foreground"
                      disabled={pending}
                      onClick={() => onDismissDraft(resolution.draft.draftId)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {zh ? '忽略' : 'Ignore'}
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  className="h-auto self-start px-1 py-0.5 text-xs font-normal text-info hover:text-info"
                  data-testid={`draft-suggestion-trigger-${fieldPath}`}
                  disabled={pending}
                  onClick={() => setComparisonOpen(true)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '有补充建议 · 查看' : 'Additional suggestion · View'}
                </Button>
                {resolution.stale ? (
                  <span className="text-xs text-warning" data-changeset-stale="true">
                    {staleDraftLabel(locale)}
                  </span>
                ) : null}
              </div>
            )
          ) : (
            <div
              className="flex flex-col gap-2 rounded-md border border-info/40 border-l-2 border-l-info bg-info/8 p-2.5 text-xs"
              data-testid={`draft-suggestion-compare-${fieldPath}`}
            >
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="min-w-0 rounded border border-border/70 bg-background/85 p-2">
                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                    {zh ? '当前内容' : 'Current content'}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-foreground">
                    {currentDoctorValue.trim().length > 0 ? currentDoctorValue : (zh ? '（空）' : '(Empty)')}
                  </p>
                </div>
                <div className="min-w-0 rounded border border-info/35 bg-background/85 p-2">
                  <div className="mb-1 text-[11px] font-medium text-info">
                    {zh ? '补充内容' : 'Suggested content'}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-foreground">
                    {resolution.suggestionText}
                  </p>
                </div>
              </div>
              <ClinicalFieldIssueList issues={resolution.issues} locale={locale} stale={resolution.stale} />
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Button agentResponsibility
                  disabled={pending}
                  onClick={() => {
                    setComparisonOpen(false)
                    lastAppend.current = null
                    if (resolution.stale) onReplaceWithSuggestion(resolution.draft, resolution.suggestionText, true)
                    else onReplaceWithSuggestion(resolution.draft, resolution.suggestionText)
                  }}
                  size="xs"
                  type="button"
                  variant="default"
                >
                  {resolution.stale ? (zh ? '核对并替换' : 'Verify and replace') : (zh ? '替换' : 'Replace')}
                </Button>
                {allowAppend ? <Button agentResponsibility
                  disabled={pending}
                  onClick={() => {
                    setComparisonOpen(false)
                    const draftId = resolution.draft.draftId
                    const retry = lastAppend.current?.draftId === draftId && lastAppend.current.value === currentDoctorValue
                    const value = retry ? currentDoctorValue : appendedText
                    lastAppend.current = { draftId, value }
                    if (resolution.stale) onAppendSuggestion(resolution.draft, value, true)
                    else onAppendSuggestion(resolution.draft, value)
                  }}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {resolution.stale ? (zh ? '核对并追加' : 'Verify and append') : (zh ? '追加' : 'Append')}
                </Button> : null}
                <Button agentResponsibility
                  disabled={pending}
                  onClick={() => {
                    setComparisonOpen(false)
                    onDismissDraft(resolution.draft.draftId)
                  }}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '忽略' : 'Ignore'}
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {isFill ? (
        <ClinicalFieldIssueList issues={resolution.issues} locale={locale} stale={resolution.stale} />
      ) : isSuggestion ? (
        !comparisonOpen ? <ClinicalFieldIssueList issues={resolution.issues} locale={locale} stale={false} /> : null
      ) : (
        <ClinicalFieldIssueList issues={resolution.issues} locale={locale} stale={false} />
      )}
    </div>
  )
}

export function CommittedRowRemoval({
  draft, locale, disabled, pending, onDismiss,
}: {
  readonly draft: ChangesetAgentDraftEntry
  readonly locale: WorkspaceLocale
  readonly disabled: boolean
  readonly pending: boolean
  readonly onDismiss: (draftId: string) => void
}) {
  const row = draft.committedRow
  if (!row) return null
  const code = 'catalogItemId' in row ? row.catalogItemId : row.serviceId
  return (
    <InlineDraftListRow
      mode="agent-remove" fieldPath={draft.fieldPath} locale={locale} disabled={disabled}
      pending={pending} onDismiss={() => onDismiss(draft.draftId)}
    >
      {locale === 'zh-CN'
        ? `${code}（${row.rowId}）已签批，移除建议已失效`
        : `${code} (${row.rowId}) was signed. Removal no longer applies.`}
    </InlineDraftListRow>
  )
}

/**
 * 列表类（诊断、四类检查、处方、住院医嘱）原位草稿行容器（B1）：
 * - 助手新增行以淡色底 + 左侧细竖线插入（不贴「助手建议」文字标签），支持逐行采纳或丢弃；
 * - 助手删除建议标记在原行上，可采纳移除或保留；
 * - 仅在硬性拦截、软性提示或资料过期时标示，预检通过不显示任何标记；
 * - 采纳后行外观与医生手写行完全一致。
 */
export function InlineDraftListRow({
  draft,
  mode,
  fieldPath,
  rowLabel,
  stale = false,
  issues = [],
  locale,
  disabled = false,
  pending = false,
  onAdopt,
  onDismiss,
  actions,
  children,
}: {
  readonly draft?: ChangesetAgentDraftEntry | undefined
  readonly mode: 'adopted' | 'agent-add' | 'agent-remove'
  readonly fieldPath?: string | undefined
  readonly rowLabel?: string | undefined
  readonly stale?: boolean | undefined
  readonly issues?: readonly InlineFieldIssue[] | undefined
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly pending?: boolean | undefined
  readonly onAdopt?: ((confirmStale: boolean) => void) | undefined
  readonly onDismiss?: (() => void) | undefined
  readonly actions?: ReactNode
  readonly children: ReactNode
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAgentRow = mode === 'agent-add' || mode === 'agent-remove'
  const hasHardBlock = issues.some(issue => issue.severity === 'hard-block')

  return (
    <div
      aria-label={rowLabel}
      className={cn(
        'group/draft-row flex min-w-0 flex-col gap-1 rounded-md border px-3 py-2 transition-colors',
        mode === 'agent-add' && 'border-info/35 border-l-2 border-l-info bg-info/8',
        mode === 'agent-remove' && 'border-warning/40 border-l-2 border-l-warning bg-warning/8',
        mode === 'adopted' && (hasHardBlock ? 'border-destructive/40 bg-destructive/5' : 'border-border bg-card'),
      )}
      data-changeset-field={fieldPath}
      data-changeset-row-mode={mode}
      role={rowLabel === undefined ? undefined : 'group'}
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className={cn('min-w-0 flex-1', mode === 'agent-remove' && 'line-through opacity-75')}>
          {children}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {actions}
          {isAgentRow && !disabled ? (
            <div className="flex items-center gap-0.5">
              {onAdopt !== undefined ? (
                <Button data-agent-responsibility=""
                  aria-label={mode === 'agent-remove'
                    ? (zh ? '采纳移除' : 'Accept removal')
                    : stale
                      ? (zh ? '核对并采纳' : 'Verify and adopt')
                      : (zh ? '采纳' : 'Adopt')}
                  disabled={pending || (draft && hasInvalidDraftPayload(draft))}
                  onClick={() => onAdopt(stale)}
                  size="xs"
                  title={stale ? (zh ? '核对并采纳' : 'Verify and adopt') : (zh ? '采纳' : 'Adopt')}
                  type="button"
                  variant="ghost"
                >
                  <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
                </Button>
              ) : null}
              {onDismiss !== undefined ? (
                <Button agentResponsibility
                  aria-label={zh ? '丢弃' : 'Dismiss'}
                  disabled={pending}
                  onClick={onDismiss}
                  size="xs"
                  title={zh ? '丢弃' : 'Dismiss'}
                  type="button"
                  variant="ghost"
                >
                  <XIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <ClinicalFieldIssueList issues={issues} locale={locale} stale={stale} />
    </div>
  )
}

/**
 * B5 体格检查客观测量值草稿条：仅渲染带合法来源引用（Observation/<id>）的客观测量草稿，须医生采纳。
 */
export function PhysicalExamMeasurementsDraftList({
  drafts,
  locale,
  disabled = false,
  pending = false,
  onAdopt,
  onDismiss,
}: {
  readonly drafts: ReadonlyArray<{
    readonly draft: ChangesetAgentDraftEntry
    readonly items: readonly PhysicalExamMeasurementItem[]
  }>
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly pending?: boolean | undefined
  readonly onAdopt: (draft: ChangesetAgentDraftEntry, confirmStale: boolean) => void
  readonly onDismiss: (draftId: string) => void
}): React.JSX.Element | null {
  if (drafts.length === 0) return null
  const zh = locale === 'zh-CN'
  return (
    <div className="mt-1.5 flex flex-col gap-1.5" data-physical-exam-measurement-drafts="" data-testid="physical-exam-measurement-drafts">
      {drafts.map(({ draft, items }) => {
        const text = items
          .map(item => `${item.label ?? item.code} ${item.value} ${item.unit}`)
          .join(' · ')
        const issues = draft.precheck.status === 'passed'
          ? []
          : draft.precheck.issues.map(issue => ({
              severity: issue.severity,
              code: issue.code,
              message: issue.message,
            }))
        return (
          <InlineDraftListRow
            disabled={disabled}
            fieldPath={draft.fieldPath}
            issues={issues}
            key={draft.draftId}
            locale={locale}
            mode="agent-add"
            onAdopt={confirmStale => onAdopt(draft, confirmStale)}
            onDismiss={() => onDismiss(draft.draftId)}
            pending={pending}
            stale={draft.stale}
          >
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="font-medium text-foreground tabular-nums">{text}</span>
              <span className="text-muted-foreground">
                {zh ? '来自已记录生命体征' : 'From recorded vital signs'}
              </span>
            </div>
          </InlineDraftListRow>
        )
      })}
    </div>
  )
}
