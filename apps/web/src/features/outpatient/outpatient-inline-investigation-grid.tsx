import {
  groupInvestigationDispatchUnits,
  resolveLaboratorySpecimenContainer,
  type DispatchableInvestigationItem,
} from '@clinmesh/core/laboratory-specimen-container'
import type {
  ChangesetAgentDraftEntry,
  ChangesetSignPreviewGroupResult,
} from '@clinmesh/contracts/clinical-proposal'
import {
  imagingIndicationSchema,
  type LaboratorySpecimenContainer,
} from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  LayoutGridIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  ClinicalFieldIssueList,
  CommittedRowRemoval,
  SectionDraftToolbar,
  extractRowIssues,
  type InlineFieldIssue,
} from '../clinical-proposal/index.ts'
import {
  InlineCellPillPopover,
  InlineOrderGridFrame,
  InlineOrderGridQuickStrip,
  type InlineQuickChipItem,
} from './inline-order-grid.tsx'
import { OutpatientSuggestionRow } from './outpatient-suggestion-row.tsx'

export type InlineInvestigationKind = 'laboratory' | 'examination' | 'imaging'

export const DEFAULT_INLINE_INDICATION_ZH = '临床评估'
export const DEFAULT_INLINE_INDICATION_EN = 'Clinical evaluation'

export const CLINICAL_INDICATION_PHRASES: Record<WorkspaceLocale, readonly string[]> = {
  'zh-CN': [
    '临床评估与随访',
    '胸痛/心悸排查',
    '咳嗽/肺部病变排查',
    '呼吸困难/心功能评估',
    '头晕/头痛评估',
    '术前/用药前评估',
  ],
  'en-US': [
    'Clinical evaluation and follow-up',
    'Chest pain or palpitation workup',
    'Cough or pulmonary lesion evaluation',
    'Dyspnea or cardiac function assessment',
    'Dizziness or headache evaluation',
    'Pre-treatment baseline assessment',
  ],
}

export function formatInlinePriceFen(priceFen: number): string {
  return `¥${(priceFen / 100).toFixed(2)}`
}

export function SpecimenCapDot({
  capColor,
  className,
}: {
  readonly capColor: LaboratorySpecimenContainer['capColor']
  readonly className?: string | undefined
}): React.JSX.Element {
  return <span aria-hidden="true" className={cn('clinmesh-specimen-cap', className)} data-cap={capColor} />
}

export function investigationKindShortLabel(kind: InlineInvestigationKind, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  if (kind === 'laboratory') return zh ? '检验' : 'Lab'
  if (kind === 'examination') return zh ? '检查' : 'Exam'
  return zh ? '放射' : 'Rad'
}

export function investigationKindBadgeVariant(kind: InlineInvestigationKind): 'info' | 'secondary' | 'outline' {
  if (kind === 'laboratory') return 'info'
  if (kind === 'examination') return 'secondary'
  return 'outline'
}

export interface InvestigationMatrixItem {
  readonly id: string
  readonly kind: InlineInvestigationKind
  readonly name: string
  readonly code?: string | undefined
  readonly checked: boolean
  readonly priceFen?: number | undefined
  readonly capColor?: LaboratorySpecimenContainer['capColor'] | undefined
  readonly disabled?: boolean | undefined
  readonly disabledReason?: string | undefined
}

export interface InvestigationMatrixGroup {
  readonly id: string
  readonly title: string
  readonly items: readonly InvestigationMatrixItem[]
}

export function HighFrequencyInvestigationMatrix({
  disabled = false,
  groups,
  locale,
  onToggle,
}: {
  readonly disabled?: boolean | undefined
  readonly groups: readonly InvestigationMatrixGroup[]
  readonly locale: WorkspaceLocale
  readonly onToggle: (item: InvestigationMatrixItem) => void
}): React.JSX.Element | null {
  const nonEmptyGroups = groups.filter(group => group.items.length > 0)
  if (nonEmptyGroups.length === 0) return null
  const zh = locale === 'zh-CN'
  const gridColsClass = nonEmptyGroups.length === 1
    ? 'grid-cols-1'
    : nonEmptyGroups.length === 2
      ? 'grid-cols-1 @min-[540px]/inv-matrix:grid-cols-2'
      : 'grid-cols-1 @min-[540px]/inv-matrix:grid-cols-2 @min-[760px]/inv-matrix:grid-cols-3'

  return (
    <div
      aria-label={zh ? '高频检验检查勾选板' : 'High-frequency investigation matrix'}
      className="@container/inv-matrix rounded-lg border bg-muted/25 p-2.5"
      data-investigation-matrix=""
      role="group"
    >
      <div className={cn('grid gap-2.5', gridColsClass)}>
        {nonEmptyGroups.map(group => (
          <div className="flex min-w-0 flex-col gap-1.5 rounded-md border bg-card p-2" key={group.id}>
            <div className="px-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
              {group.title}
            </div>
            <div className="flex flex-col gap-1">
              {group.items.map((item) => {
                const isDisabled = disabled || item.disabled === true
                const ariaLabel = item.disabledReason
                  ? `${item.name}（${item.disabledReason}）`
                  : item.name
                return (
                  <Button
                    key={`${item.kind}:${item.id}`}
                    agentResponsibility
                    aria-label={ariaLabel}
                    aria-pressed={item.checked}
                    className={cn(
                      'h-auto min-h-7.5 w-full justify-start gap-2 rounded-md border px-2 py-1.5 text-left text-xs font-normal whitespace-normal shadow-none',
                      item.checked
                        ? 'border-info/45 bg-info/10 text-foreground hover:bg-info/15'
                        : 'border-transparent bg-transparent text-foreground hover:border-border hover:bg-muted/60',
                      isDisabled && 'opacity-50',
                    )}
                    disabled={isDisabled}
                    onClick={() => onToggle(item)}
                    size="xs"
                    title={item.disabledReason ?? item.name}
                    type="button"
                    variant="ghost"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'flex size-3.5 shrink-0 items-center justify-center rounded-xs border',
                        item.checked
                          ? 'border-info bg-info text-info-foreground'
                          : 'border-input bg-card',
                      )}
                    >
                      {item.checked ? <CheckIcon className="size-2.5" /> : null}
                    </span>
                    {item.capColor !== undefined ? <SpecimenCapDot capColor={item.capColor} className="size-2" /> : null}
                    <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
                    {item.disabledReason ? (
                      <span className="shrink-0 text-[11px] text-warning">{item.disabledReason}</span>
                    ) : item.priceFen !== undefined ? (
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                        {formatInlinePriceFen(item.priceFen)}
                      </span>
                    ) : null}
                  </Button>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export interface SpecimenFooterEntry extends DispatchableInvestigationItem {
  readonly departmentLabel?: string | undefined
  readonly priceFen?: number | undefined
}

export function SpecimenTubeFooterSummary({
  entries,
  locale,
}: {
  readonly entries: readonly SpecimenFooterEntry[]
  readonly locale: WorkspaceLocale
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const units = groupInvestigationDispatchUnits(entries)

  const tubeBadges: Array<{
    readonly key: string
    readonly capColor: LaboratorySpecimenContainer['capColor']
    readonly label: string
    readonly count: number
  }> = []
  const deptCounts = new Map<string, number>()

  for (const unit of units) {
    if (unit.unitKind === 'tube') {
      const label = zh ? unit.container.containerNameZh : unit.container.containerNameEn
      const existing = tubeBadges.find(entry => entry.capColor === unit.container.capColor && entry.label === label)
      if (existing !== undefined) {
        // Count tubes of the same container type
        const idx = tubeBadges.indexOf(existing)
        tubeBadges[idx] = { ...existing, count: existing.count + 1 }
      } else {
        tubeBadges.push({
          key: unit.groupKey,
          capColor: unit.container.capColor,
          label,
          count: 1,
        })
      }
    } else if (unit.unitKind === 'non-specimen') {
      const dept = unit.item.departmentLabel
        ?? (unit.kind === 'examination' ? (zh ? '功能检查' : 'Functional exam') : (zh ? '放射科' : 'Radiology'))
      deptCounts.set(dept, (deptCounts.get(dept) ?? 0) + 1)
    }
  }

  let totalFen = 0
  let hasAnyPrice = false
  for (const entry of entries) {
    if (entry.priceFen !== undefined) {
      totalFen += entry.priceFen
      hasAnyPrice = true
    }
  }

  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-specimen-summary="">
        <span className="shrink-0">{zh ? '采血管 / 科室汇总：' : 'Tubes / depts:'}</span>
        {entries.length === 0 ? (
          <span>{zh ? '暂无待签项目' : 'No pending orders'}</span>
        ) : (
          <>
            {tubeBadges.map(badge => (
              <Badge className="gap-1.5 bg-card font-normal tabular-nums" key={badge.key} variant="outline">
                <SpecimenCapDot capColor={badge.capColor} className="size-2" />
                <span>{badge.label} ×{badge.count}</span>
              </Badge>
            ))}
            {[...deptCounts.entries()].map(([dept, count]) => (
              <Badge className="bg-card font-normal tabular-nums" key={`dept:${dept}`} variant="outline">
                {dept} ×{count}
              </Badge>
            ))}
          </>
        )}
      </div>
      <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
        {zh ? `待签 ${entries.length} 项` : `${entries.length} pending`}
        {hasAnyPrice ? (zh ? ` · 预估合计 ${formatInlinePriceFen(totalFen)}` : ` · Est. ${formatInlinePriceFen(totalFen)}`) : ''}
      </span>
    </>
  )
}

export interface InlineIndicationCommitOptions {
  readonly expectedRev: number
  readonly confirmRetry: boolean
}

export interface InlineIndicationCommitResult {
  readonly ok: boolean
  readonly conflict?: boolean
}

export function InlineIndicationTextCell({
  changesetRev = 0,
  disabled = false,
  itemName,
  locale,
  onCommit,
  value,
}: {
  readonly changesetRev?: number | undefined
  readonly disabled?: boolean | undefined
  readonly itemName: string
  readonly locale: WorkspaceLocale
  readonly onCommit: (
    nextIndication: string,
    options: InlineIndicationCommitOptions,
  ) => Promise<boolean | InlineIndicationCommitResult>
  readonly value: string
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [draft, setDraft] = useState(value)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<'error' | 'conflict' | null>(null)
  const [saving, setSaving] = useState(false)
  const dirtyBaseRevRef = useRef<number | null>(null)

  useEffect(() => {
    if (dirtyBaseRevRef.current === null) {
      setDraft(value)
      setValidationError(null)
      setSaveError(null)
    }
  }, [value])

  const commit = async (nextValue: string, confirmRetry: boolean) => {
    if (!confirmRetry && saveError !== null) return
    const trimmed = nextValue.trim()
    const parsed = imagingIndicationSchema.safeParse(trimmed)
    if (!parsed.success) {
      setValidationError(zh ? '检查指征至少填写 2 个字' : 'Enter at least 2 characters')
      return
    }
    setValidationError(null)
    if (!confirmRetry && trimmed === value.trim()) {
      dirtyBaseRevRef.current = null
      setSaveError(null)
      return
    }
    const expectedRev = confirmRetry ? changesetRev : (dirtyBaseRevRef.current ?? changesetRev)
    setSaving(true)
    setSaveError(null)
    const rawResult = await onCommit(trimmed, { expectedRev, confirmRetry })
    const result: InlineIndicationCommitResult = typeof rawResult === 'boolean' ? { ok: rawResult } : rawResult
    setSaving(false)
    if (result.ok) {
      dirtyBaseRevRef.current = null
      setSaveError(null)
    } else {
      setSaveError(result.conflict ? 'conflict' : 'error')
    }
  }

  const phrases = CLINICAL_INDICATION_PHRASES[locale]

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-1">
        <Input
          aria-invalid={validationError !== null || saveError !== null || undefined}
          aria-label={zh ? `${itemName} 检查指征` : `${itemName} clinical indication`}
          className={cn(
            'h-7 min-w-0 flex-1 border-transparent bg-transparent px-1.5 text-xs shadow-none transition-colors hover:border-border hover:bg-card focus-visible:border-ring focus-visible:bg-card dark:bg-transparent dark:hover:bg-card dark:focus-visible:bg-card',
            (validationError !== null || saveError !== null) && 'border-destructive/60 bg-card dark:bg-card',
          )}
          disabled={disabled || saving}
          maxLength={500}
          onBlur={() => { void commit(draft, false) }}
          onChange={(event) => {
            if (dirtyBaseRevRef.current === null) {
              dirtyBaseRevRef.current = changesetRev
            }
            const next = event.currentTarget.value
            setDraft(next)
            if (validationError !== null && imagingIndicationSchema.safeParse(next.trim()).success) {
              setValidationError(null)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void commit(draft, saveError !== null)
            }
          }}
          placeholder={zh ? '填写检查指征（≥2字）…' : 'Clinical indication (2+ chars)…'}
          value={draft}
        />
        {disabled ? null : (
          <InlineCellPillPopover
            ariaLabel={zh ? `${itemName} 快捷指征短语` : `${itemName} indication phrases`}
            contentClassName="w-60 p-1.5"
            disabled={disabled || saving}
            label={zh ? '短语' : 'Phrases'}
            title={zh ? '常用检查指征' : 'Common indications'}
            tone="secondary"
          >
            {close => (
              <div className="flex flex-col gap-0.5">
                {phrases.map(phrase => (
                  <Button
                    key={phrase}
                    agentResponsibility
                    className="h-auto justify-start whitespace-normal px-2 py-1.5 text-left text-xs font-normal"
                    onClick={() => {
                      if (dirtyBaseRevRef.current === null) {
                        dirtyBaseRevRef.current = changesetRev
                      }
                      setDraft(phrase)
                      close()
                      void commit(phrase, true)
                    }}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {phrase}
                  </Button>
                ))}
              </div>
            )}
          </InlineCellPillPopover>
        )}
      </div>
      {validationError ? (
        <span className="text-[11px] text-destructive" role="alert">{validationError}</span>
      ) : saveError !== null ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-destructive" role="alert">
          <span>
            {saveError === 'conflict'
              ? (zh ? '草稿已被其他更新修改，请核对后重试保存' : 'Draft updated elsewhere; review and retry save')
              : (zh ? '指征未保存，请重试' : 'Indication not saved; retry')}
          </span>
          <Button
            agentResponsibility
            className="h-5 px-1.5 text-[11px]"
            disabled={disabled || saving}
            onClick={() => { void commit(draft, true) }}
            size="xs"
            type="button"
            variant="outline"
          >
            {saveError === 'conflict'
              ? (zh ? '核对后重试保存' : 'Review & retry save')
              : (zh ? '重试' : 'Retry')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export interface InlineInvestigationAdoptedRow {
  readonly rowId: string
  readonly kind: InlineInvestigationKind
  readonly title: string
  readonly code?: string | undefined
  readonly capColor?: LaboratorySpecimenContainer['capColor'] | undefined
  readonly indicationNode: ReactNode
  readonly specimenText?: string | undefined
  readonly tatOrMethodText?: string | undefined
  readonly priceNode?: ReactNode
  readonly extra?: ReactNode
  readonly previewGroup?: ChangesetSignPreviewGroupResult | undefined
  readonly removeDraft?: ChangesetAgentDraftEntry | undefined
  readonly onRemove: () => void
  readonly onAdoptRemove?: ((confirmStale: boolean) => void) | undefined
  readonly onDismissRemove?: (() => void) | undefined
}

export interface InlineInvestigationAgentRow {
  readonly draft: ChangesetAgentDraftEntry
  readonly rowId: string
  readonly kind: InlineInvestigationKind
  readonly title: string
  readonly subtitle?: string | undefined
  readonly extra?: ReactNode
  readonly issues?: readonly InlineFieldIssue[] | undefined
  readonly onAdopt: (confirmStale: boolean) => void
  readonly onDismiss: () => void
}

export function resolveLabMatrixGroupKey(
  item: {
    readonly referenceConcept?: { readonly code?: string | undefined } | undefined
    readonly specimen?: { readonly code?: string | undefined; readonly display?: string | null | undefined } | undefined
    readonly specimenContainer?: LaboratorySpecimenContainer | null | undefined
  },
  locale: WorkspaceLocale,
): { readonly id: string; readonly title: string; readonly capColor: LaboratorySpecimenContainer['capColor'] } {
  const zh = locale === 'zh-CN'
  const container = resolveLaboratorySpecimenContainer({
    referenceCode: item.referenceConcept?.code,
    specimen: item.specimen,
    specimenContainer: item.specimenContainer,
  })
  if (container.capColor === 'purple') {
    return { id: 'lab-purple', title: zh ? '全血 / 紫头管' : 'Whole blood · Purple', capColor: container.capColor }
  }
  if (container.capColor === 'yellow') {
    return { id: 'lab-yellow', title: zh ? '血清生化 / 黄头管' : 'Serum · Yellow', capColor: container.capColor }
  }
  return { id: 'lab-other', title: zh ? '凝血 · 尿液 · 其他检验' : 'Coagulation · Urine · Other', capColor: container.capColor }
}

export function InlineInvestigationTable({
  addRowControl,
  adoptedRows,
  agentAddRows,
  capCountText,
  emptyText,
  errorMessage,
  expiredRemovals = [],
  footerEntries,
  headerExtra,
  incompleteDrafts = [],
  locale,
  matrixOpen,
  matrixToggleAvailable = false,
  notice,
  onAdoptAll,
  onDiscardAll,
  onDismissIncomplete,
  onDismissExpiredRemoval,
  onToggleMatrix,
  onUndoTurn,
  pending = false,
  quickItems = [],
  onQuickPick,
  quickLabel,
  readOnly,
  sectionDraftToolbarProps,
}: {
  readonly addRowControl?: ReactNode
  readonly adoptedRows: readonly InlineInvestigationAdoptedRow[]
  readonly agentAddRows: readonly InlineInvestigationAgentRow[]
  readonly capCountText?: string | undefined
  readonly emptyText: string
  readonly errorMessage?: string | null | undefined
  readonly expiredRemovals?: readonly ChangesetAgentDraftEntry[] | undefined
  readonly footerEntries: readonly SpecimenFooterEntry[]
  readonly headerExtra?: ReactNode
  readonly incompleteDrafts?: readonly ChangesetAgentDraftEntry[] | undefined
  readonly locale: WorkspaceLocale
  readonly matrixOpen: boolean
  readonly matrixToggleAvailable?: boolean | undefined
  readonly notice?: string | undefined
  readonly onAdoptAll?: (() => void) | undefined
  readonly onDiscardAll?: (() => void) | undefined
  readonly onDismissIncomplete?: ((draft: ChangesetAgentDraftEntry) => void) | undefined
  readonly onDismissExpiredRemoval?: ((draft: ChangesetAgentDraftEntry) => void) | undefined
  readonly onToggleMatrix?: (() => void) | undefined
  readonly onUndoTurn?: ((turnId: string) => void) | undefined
  readonly pending?: boolean | undefined
  readonly quickItems?: readonly InlineQuickChipItem[] | undefined
  readonly onQuickPick?: ((id: string) => void) | undefined
  readonly quickLabel?: string | undefined
  readonly readOnly: boolean
  readonly sectionDraftToolbarProps?: {
    readonly adoptAllLabel: string
    readonly hasNonStaleDrafts: boolean
    readonly latestTurnId?: string | undefined
    readonly unadoptedCount: number
  } | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const showEmptyRow =
    adoptedRows.length === 0
    && agentAddRows.length === 0
    && incompleteDrafts.length === 0
    && expiredRemovals.length === 0

  const header = (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {capCountText ? (
          <Badge className="font-mono tabular-nums" variant="outline">{capCountText}</Badge>
        ) : null}
        {!readOnly && matrixToggleAvailable && onToggleMatrix !== undefined ? (
          <Button
            aria-expanded={matrixOpen}
            className="h-7 gap-1.5 text-xs"
            onClick={onToggleMatrix}
            size="xs"
            type="button"
            variant={matrixOpen ? 'secondary' : 'outline'}
          >
            <LayoutGridIcon aria-hidden="true" className="size-3.5" />
            <span>{matrixOpen ? (zh ? '收起高频勾选板' : 'Hide quick matrix') : (zh ? '展开高频勾选板' : 'Show quick matrix')}</span>
            {matrixOpen ? <ChevronUpIcon aria-hidden="true" className="size-3" /> : <ChevronDownIcon aria-hidden="true" className="size-3" />}
          </Button>
        ) : null}
        {headerExtra}
        {!readOnly && adoptedRows.length > 0 && onDiscardAll !== undefined ? (
          <Button
            agentResponsibility
            disabled={pending}
            onClick={onDiscardAll}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Trash2Icon aria-hidden="true" data-icon="inline-start" />
            {zh ? '清空待签批' : 'Clear pending'}
          </Button>
        ) : null}
      </div>
      {!readOnly && sectionDraftToolbarProps !== undefined && onAdoptAll !== undefined && onUndoTurn !== undefined ? (
        <SectionDraftToolbar
          adoptAllLabel={sectionDraftToolbarProps.adoptAllLabel}
          disabled={readOnly}
          hasNonStaleDrafts={sectionDraftToolbarProps.hasNonStaleDrafts}
          latestTurnId={sectionDraftToolbarProps.latestTurnId}
          locale={locale}
          onAdoptAll={onAdoptAll}
          onUndoTurn={onUndoTurn}
          pending={pending}
          unadoptedCount={sectionDraftToolbarProps.unadoptedCount}
        />
      ) : null}
    </>
  )

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {errorMessage ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '待签批变更未保存' : 'Changeset update failed'}</AlertTitle>
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}
      {notice ? (
        <p className="text-xs text-destructive" role="alert">{notice}</p>
      ) : null}
      {incompleteDrafts.map(draft => (
        <div className="flex items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm" key={draft.draftId}>
          <span className="min-w-0 flex-1 break-words">{draft.rationale || draft.rowId}</span>
          <span className="text-xs text-warning">
            {draft.precheck.issues.find(issue => issue.severity === 'hard-block')?.message
              ?? (zh ? '待补选项目或指征' : 'Select item or indication')}
          </span>
          {!readOnly && onDismissIncomplete !== undefined ? (
            <Button
              agentResponsibility
              disabled={pending}
              onClick={() => onDismissIncomplete(draft)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {zh ? '忽略' : 'Ignore'}
            </Button>
          ) : null}
        </div>
      ))}
      {expiredRemovals.map(draft => (
        <CommittedRowRemoval
          disabled={readOnly}
          draft={draft}
          key={draft.draftId}
          locale={locale}
          onDismiss={() => onDismissExpiredRemoval?.(draft)}
          pending={pending}
        />
      ))}

      <InlineOrderGridFrame
        footer={<SpecimenTubeFooterSummary entries={footerEntries} locale={locale} />}
        header={header}
        quickStrip={!readOnly && !matrixOpen && onQuickPick !== undefined ? (
          <InlineOrderGridQuickStrip
            agentResponsibility
            disabled={pending}
            items={quickItems}
            label={quickLabel ?? (zh ? '快捷补加：' : 'Quick add:')}
            onPick={onQuickPick}
          />
        ) : undefined}
      >
        <Table className="min-w-[600px]">
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <TableHead className="w-22 text-xs">{zh ? '类别' : 'Type'}</TableHead>
              <TableHead className="min-w-44 text-xs">{zh ? '项目名称 & 编码' : 'Item & Code'}</TableHead>
              <TableHead className="min-w-48 text-xs">{zh ? '适应证 / 检查指征' : 'Indication'}</TableHead>
              <TableHead className="w-32 text-xs">{zh ? '标本 / 部位' : 'Specimen / Site'}</TableHead>
              <TableHead className="w-24 text-right text-xs">{zh ? '参考价' : 'Price'}</TableHead>
              <TableHead className="w-16 text-right text-xs"><span className="sr-only">{zh ? '操作' : 'Actions'}</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {showEmptyRow ? (
              <TableRow className="hover:bg-transparent">
                <TableCell className="py-4 text-center text-xs text-muted-foreground" colSpan={6}>
                  {emptyText}
                </TableCell>
              </TableRow>
            ) : null}

            {adoptedRows.map((row) => {
              const issues = extractRowIssues({
                rowId: row.rowId,
                draft: row.removeDraft,
                previewGroup: row.previewGroup,
              })
              const hasHardBlock = issues.some(issue => issue.severity === 'hard-block')
              return (
                <TableRow
                  className={cn(
                    'group/row align-middle',
                    row.removeDraft !== undefined && 'bg-destructive/5',
                    hasHardBlock && 'bg-destructive/5',
                  )}
                  data-changeset-field={`investigation.items[${row.rowId}]`}
                  data-changeset-row-mode={row.removeDraft === undefined ? 'adopted' : 'agent-remove'}
                  key={`${row.kind}:${row.rowId}`}
                >
                  <TableCell className="py-2 align-middle">
                    <Badge className="gap-1.5 font-normal" variant={investigationKindBadgeVariant(row.kind)}>
                      {row.capColor !== undefined ? <SpecimenCapDot capColor={row.capColor} className="size-2" /> : null}
                      <span>{investigationKindShortLabel(row.kind, locale)}</span>
                    </Badge>
                  </TableCell>
                  <TableCell className="py-2 align-middle whitespace-normal">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className={cn('text-sm font-medium break-words', row.removeDraft !== undefined && 'line-through text-muted-foreground')}>
                        {row.title}
                      </span>
                      {row.code ? (
                        <span className="font-mono text-[11px] text-muted-foreground">{row.code}</span>
                      ) : null}
                      {row.extra}
                      <ClinicalFieldIssueList issues={issues} locale={locale} stale={row.removeDraft?.stale ?? false} />
                    </div>
                  </TableCell>
                  <TableCell className="py-2 align-middle whitespace-normal">
                    {row.indicationNode}
                  </TableCell>
                  <TableCell className="py-2 align-middle text-xs text-muted-foreground whitespace-normal">
                    {row.specimenText ? <div className="break-words">{row.specimenText}</div> : null}
                    {row.tatOrMethodText ? <div className="text-[11px] opacity-85">{row.tatOrMethodText}</div> : null}
                    {!row.specimenText && !row.tatOrMethodText ? '—' : null}
                  </TableCell>
                  <TableCell className="py-2 text-right align-middle font-mono text-xs tabular-nums">
                    {row.priceNode ?? <span className="text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="py-2 text-right align-middle">
                    {readOnly ? null : row.removeDraft !== undefined ? (
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          agentResponsibility
                          disabled={pending}
                          onClick={() => row.onAdoptRemove?.(row.removeDraft!.stale)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {row.removeDraft.stale ? (zh ? '核对并移除' : 'Verify & remove') : (zh ? '确认移除' : 'Remove')}
                        </Button>
                        <Button
                          agentResponsibility
                          aria-label={zh ? '忽略' : 'Ignore'}
                          disabled={pending}
                          onClick={() => row.onDismissRemove?.()}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          <XIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                        </Button>
                      </div>
                    ) : (
                      <Button
                        agentResponsibility
                        aria-label={`${zh ? '移除' : 'Remove'} ${row.title}`}
                        className="text-muted-foreground hover:text-destructive"
                        disabled={pending}
                        onClick={row.onRemove}
                        size="icon-xs"
                        title={zh ? '移除' : 'Remove'}
                        type="button"
                        variant="ghost"
                      >
                        <XIcon aria-hidden="true" className="size-3.5" />
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}

            {agentAddRows.map(row => (
              <TableRow className="bg-info/5 hover:bg-info/5" key={row.draft.draftId}>
                <TableCell className="p-1.5 whitespace-normal" colSpan={6}>
                  <OutpatientSuggestionRow
                    action={zh ? '加入' : 'Add'}
                    disabled={readOnly}
                    draft={row.draft}
                    issues={row.issues ?? []}
                    locale={locale}
                    onAdopt={confirmStale => row.onAdopt(confirmStale)}
                    onDismiss={row.onDismiss}
                    pending={pending}
                  >
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
                      <Badge className="font-normal" variant={investigationKindBadgeVariant(row.kind)}>
                        {investigationKindShortLabel(row.kind, locale)}
                      </Badge>
                      <span className="font-medium text-foreground break-words">{row.title}</span>
                      {row.subtitle ? (
                        <span className="text-xs text-muted-foreground break-words">{row.subtitle}</span>
                      ) : null}
                      {row.extra}
                    </div>
                  </OutpatientSuggestionRow>
                </TableCell>
              </TableRow>
            ))}

            {!readOnly && addRowControl ? (
              <TableRow className="bg-info/5 hover:bg-info/5" data-inline-add-row="">
                <TableCell className="px-3 py-2" colSpan={6}>{addRowControl}</TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </InlineOrderGridFrame>
    </div>
  )
}
