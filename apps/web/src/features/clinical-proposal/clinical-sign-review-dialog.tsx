import { NoteOrigins, noteSignReview } from './note-sign-review.tsx'
import type {
  ChangesetSignPreviewGroupResult,
  ClinicalChangesetGroupView,
  ClinicalChangesetSignPreviewResult,
  ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalOverrideReason } from '@clinmesh/contracts/clinical-quality'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  PaperImpressionDiagnosisSection,
  PaperVitalsStrip,
  resolvePaperPhysicalExamDisplay,
} from '../../shell/clinical-document-paper-chrome.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ClinicalSignPaperSheet, type ClinicalSignPaperMeta } from './clinical-sign-paper.tsx'
import {
  computeSafeSubsetAfterSkippingBlocked,
  formatPrescriptionSplitSummary,
  groupHasHardBlock,
  groupHasWarning,
  resolveCorrectionTarget,
} from './sign-bar-model.ts'
import { locateSignIssues, type SignFactItem } from './sign-facts.ts'

const DEGRADED_CLINICAL_COPY = {
  zh: '部分安全校验将在签批执行时进行',
  en: 'Some safety checks will run during signing execution',
} as const

const OVERRIDE_REASONS: ReadonlyArray<{
  readonly code: ClinicalOverrideReason
  readonly zh: string
  readonly en: string
}> = [
  { code: 'clinical-judgement', zh: '临床综合判断', en: 'Clinical judgement' },
  { code: 'documented-contraindication', zh: '已记录特殊情况／禁忌评估', en: 'Documented clinical justification' },
  { code: 'external-result-verified', zh: '已核实院外检查结果', en: 'External result verified' },
  { code: 'result-pending-follow-up', zh: '结果待回并将随访复核', en: 'Result pending follow-up' },
  { code: 'patient-informed-refusal', zh: '患者知情选择', en: 'Patient informed choice' },
  { code: 'emergency-care', zh: '急诊／紧急处置需要', en: 'Urgent clinical need' },
]

export function SignIssues({ issues }: { issues: ChangesetSignPreviewGroupResult['issues'] }) {
  if (issues.length === 0) return null
  return (
    <ul className="flex flex-col gap-1 text-xs">
      {issues.map((issue, index) => (
        <li
          key={`${issue.code}-${index}`}
          className={cn(
            'rounded px-2 py-1',
            issue.severity === 'hard-block'
              ? 'bg-destructive/10 text-destructive'
              : 'bg-warning/10 text-foreground',
          )}
        >
          {issue.message}
        </li>
      ))}
    </ul>
  )
}

export interface ClinicalSignReviewDialogProps {
  readonly open: boolean
  readonly locale: WorkspaceLocale
  readonly outpatient: boolean
  readonly changeset: ClinicalChangesetView | null
  readonly activePreview: ClinicalChangesetSignPreviewResult | null
  readonly signableGroups: readonly ClinicalChangesetGroupView[]
  readonly noteGroup: ClinicalChangesetGroupView | undefined
  readonly latestPreviewByGroupId: ReadonlyMap<string, ChangesetSignPreviewGroupResult>
  readonly factsByGroup: ReadonlyMap<string, readonly SignFactItem[]>
  readonly namesReady: boolean
  readonly signLabel: string | null
  readonly paperMeta?: ClinicalSignPaperMeta | undefined
  readonly modalBusy: boolean
  readonly modalRechecking: boolean
  readonly previewPending: boolean
  readonly signPending: boolean
  readonly modalScopeNotice: string | null
  readonly actionError: string | null
  readonly modalSafeSubset: ReturnType<typeof computeSafeSubsetAfterSkippingBlocked> | null
  readonly requiresOverrideNote: boolean
  readonly overrideReady: boolean
  readonly overrideReasonCode: ClinicalOverrideReason
  readonly overrideNote: string
  readonly totalUnadoptedDrafts: number
  readonly canRemoveGroup?: ((groupId: string) => boolean) | undefined
  readonly labelForGroup: (group: Pick<ClinicalChangesetGroupView, 'groupId' | 'groupKind' | 'investigationKind'>) => string
  readonly onOpenChange: (open: boolean) => void
  readonly onToggleScope: (groupId: string, checked: boolean) => void
  readonly onSkipBlocked: () => void
  readonly onNavigateToCorrection: (
    previewGroup: ChangesetSignPreviewGroupResult,
    draftGroup?: ClinicalChangesetGroupView | undefined,
  ) => void
  readonly onOverrideReasonChange: (code: ClinicalOverrideReason) => void
  readonly onOverrideNoteChange: (note: string) => void
  readonly onExecuteSign: () => void
}

export function ClinicalSignReviewDialog({
  open,
  locale,
  outpatient,
  changeset,
  activePreview,
  signableGroups,
  noteGroup,
  latestPreviewByGroupId,
  factsByGroup,
  namesReady,
  signLabel,
  paperMeta,
  modalBusy,
  modalRechecking,
  previewPending,
  signPending,
  modalScopeNotice,
  actionError,
  modalSafeSubset,
  requiresOverrideNote,
  overrideReady,
  overrideReasonCode,
  overrideNote,
  totalUnadoptedDrafts,
  canRemoveGroup,
  labelForGroup,
  onOpenChange,
  onToggleScope,
  onSkipBlocked,
  onNavigateToCorrection,
  onOverrideReasonChange,
  onOverrideNoteChange,
  onExecuteSign,
}: ClinicalSignReviewDialogProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const signableCount = signableGroups.length
  const reviewingNote = outpatient && noteGroup && activePreview?.selectedGroupIds.includes(noteGroup.groupId)
    ? noteSignReview(noteGroup, zh)
    : null
  const conflicts = reviewingNote?.conflicts ?? 0

  const joinGroupLabels = (
    ids: readonly string[],
    sourceGroups: ReadonlyArray<Pick<ClinicalChangesetGroupView, 'groupId' | 'groupKind' | 'investigationKind'>>,
  ) => {
    const byId = new Map(sourceGroups.map(group => [group.groupId, group]))
    return ids
      .map(id => byId.get(id))
      .filter((group): group is Pick<ClinicalChangesetGroupView, 'groupId' | 'groupKind' | 'investigationKind'> => group !== undefined)
      .map(group => labelForGroup(group))
      .join(zh ? '、' : ', ')
  }

  const modalBlockedCount = modalSafeSubset?.blockedGroupIds.length ?? 0
  const showModalSkipButton = activePreview !== null
    && modalSafeSubset !== null
    && modalBlockedCount > 0
    && modalSafeSubset.safeGroupIds.length > 0
  const showModalPrereqCallout = outpatient
    && modalSafeSubset !== null
    && modalBlockedCount > 0
    && modalSafeSubset.droppedForPrerequisiteIds.length > 0

  const renderGroupModalActions = (
    group: ChangesetSignPreviewGroupResult,
    draftGroup: ClinicalChangesetGroupView | undefined,
    isBlocked: boolean,
  ) => {
    if (!isBlocked) return null
    const canFix = outpatient && resolveCorrectionTarget(group, draftGroup) !== null
    const canRemove = activePreview !== null
      && activePreview.groups.length > 1
      && (canRemoveGroup?.(group.groupId) ?? true)
    if (!canFix && !canRemove) return null
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {canFix ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={modalBusy}
            onClick={() => onNavigateToCorrection(group, draftGroup)}
          >
            {zh ? '前往修改 →' : 'Edit →'}
          </Button>
        ) : null}
        {canRemove ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            agentResponsibility
            disabled={modalBusy}
            onClick={() => onToggleScope(group.groupId, false)}
          >
            {zh ? '移出本次签批' : 'Exclude'}
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <AlertDialog
      open={open}
      pending={signPending}
      onOpenChange={onOpenChange}
    >
      <AlertDialogContent
        className={cn(
          'flex max-h-[calc(100svh-2rem)] flex-col overflow-hidden',
          reviewingNote
            ? 'data-[size=default]:sm:max-w-4xl'
            : outpatient
              ? 'data-[size=default]:sm:max-w-2xl'
              : 'data-[size=default]:sm:max-w-xl',
        )}
      >
        <AlertDialogHeader className="shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <AlertDialogTitle>
              {outpatient ? (zh ? '签署前核对' : 'Review before signing') : zh
                ? `签批确认（${activePreview?.groups.length ?? 0} 项）`
                : `Confirm signing (${activePreview?.groups.length ?? 0})`}
            </AlertDialogTitle>
            {modalRechecking || previewPending ? (
              <Badge variant="outline" className="gap-1 border-info/40 bg-info/10 text-xs text-info">
                <Spinner className="size-3" aria-hidden="true" />
                <span>{zh ? '重新校验中…' : 'Rechecking…'}</span>
              </Badge>
            ) : null}
          </div>
          {activePreview?.subjectKind === 'outpatient' ? null : <AlertDialogDescription>
            {zh
              ? '请核对以下已采纳临床记录与医嘱内容，确认后将按临床顺序执行签批。'
              : 'Review the adopted clinical changes below before signing in clinical order.'}
          </AlertDialogDescription>}
        </AlertDialogHeader>

        {activePreview !== null ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            {signableCount > 1 ? (
              <div
                data-modal-scope-bar="true"
                className="flex max-h-24 shrink-0 flex-wrap items-center gap-2 overflow-y-auto rounded-md border border-border bg-muted/50 px-3 py-2 text-xs"
              >
                <span className="font-medium text-foreground">
                  {zh ? '本次签批范围：' : 'Signing scope:'}
                </span>
                {signableGroups.map((group) => {
                  const inPreview = activePreview.selectedGroupIds.includes(group.groupId)
                  const previewG = activePreview.groups.find(item => item.groupId === group.groupId)
                    ?? latestPreviewByGroupId.get(group.groupId)
                  const isBlocked = groupHasHardBlock(previewG)
                  const label = labelForGroup(group)
                  return (
                    <label
                      key={group.groupId}
                      className={cn(
                        'inline-flex cursor-pointer items-center gap-1.5 rounded-full border bg-card px-2.5 py-0.5 text-xs',
                        isBlocked ? 'border-destructive/45' : 'border-border',
                        modalBusy && 'pointer-events-none opacity-60',
                      )}
                    >
                      <Checkbox
                        checked={inPreview}
                        data-agent-responsibility=""
                        disabled={modalBusy}
                        aria-label={zh ? `签批范围：${label}` : `Scope: ${label}`}
                        onCheckedChange={nextChecked => onToggleScope(group.groupId, nextChecked)}
                      />
                      <span>{label}</span>
                      {isBlocked ? (
                        <span className="text-xs text-destructive">{zh ? '拦截' : 'Blocked'}</span>
                      ) : null}
                    </label>
                  )
                })}
              </div>
            ) : null}

            <div
              className={cn(
                'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-sm transition-opacity',
                (modalRechecking || previewPending) && 'pointer-events-none opacity-55',
              )}
            >
              {modalScopeNotice !== null ? (
                <Alert className="border-info/40 bg-info/5 py-2">
                  <AlertDescription className="text-xs text-foreground">{modalScopeNotice}</AlertDescription>
                </Alert>
              ) : null}

              {showModalPrereqCallout && modalSafeSubset !== null ? (
                <Alert
                  data-modal-prereq-callout="true"
                  className="border-warning/45 bg-warning/10 py-2"
                >
                  <AlertDescription className="text-xs text-foreground">
                    <strong>{zh ? '前置依赖说明：' : 'Prerequisite notice: '}</strong>
                    {(() => {
                      const blockedPrereqNames = joinGroupLabels(modalSafeSubset.blockedPrereqGroupIds, activePreview.groups)
                      const dependentNames = joinGroupLabels(modalSafeSubset.droppedForPrerequisiteIds, signableGroups)
                      const safeNames = joinGroupLabels(modalSafeSubset.safeGroupIds, signableGroups)
                      if (zh) {
                        return `「${blockedPrereqNames}」存在拦截，因此「${dependentNames}」需等待前置签署后才可签发。${safeNames ? `你仍可先单独核对并签署「${safeNames}」。` : ''}`
                      }
                      return `${blockedPrereqNames} is blocked, so ${dependentNames} must wait until prerequisites are signed.${safeNames ? ` You can still review and sign ${safeNames} first.` : ''}`
                    })()}
                  </AlertDescription>
                </Alert>
              ) : null}

              {activePreview.reportReview && <section className="rounded-lg border border-info/40 bg-info/5 p-3">
                <h3 className="font-semibold text-info">{zh ? '本次签署同时复核以下最新报告' : 'Review these current reports with this signature'}</h3>
                {activePreview.reportReview.reports.map(report => <p className="mt-0.5 text-xs text-foreground" key={report.reportId}>
                  {report.name} · {zh ? `第 ${report.revision} 版` : `Revision ${report.revision}`}
                </p>)}
              </section>}
              {activePreview.degraded ? (
                <Alert className="border-warning/40 bg-warning/10 py-2">
                  <AlertDescription className="text-xs text-foreground">
                    {zh ? DEGRADED_CLINICAL_COPY.zh : DEGRADED_CLINICAL_COPY.en}
                  </AlertDescription>
                </Alert>
              ) : null}

              {actionError !== null ? (
                <Alert variant="destructive" className="py-2">
                  <AlertDescription className="text-xs">{actionError}</AlertDescription>
                </Alert>
              ) : null}

              <ul className="flex flex-col gap-2" data-modal-preview-groups="true">
                {activePreview.groups.map((group) => {
                  const label = labelForGroup(group)
                  const draftGroup = signableGroups.find(item => item.groupId === group.groupId)
                  const facts = factsByGroup.get(group.groupId) ?? []
                  const { rows, groupIssues } = locateSignIssues([...facts], group.issues)
                  const isBlocked = groupHasHardBlock(group)
                  const isWarn = groupHasWarning(group)
                  const statusBadge = isBlocked ? (
                    <Badge variant="destructive">{zh ? '拦截' : 'Blocked'}</Badge>
                  ) : isWarn ? (
                    <Badge variant="outline" className="border-warning text-warning">
                      {zh ? '需确认提示' : 'Warning'}
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="border-success/50 text-success">
                      {zh ? '就绪' : 'Ready'}
                    </Badge>
                  )
                  const groupActions = renderGroupModalActions(group, draftGroup, isBlocked)

                  if (outpatient && group.groupKind === 'clinical-note') {
                    const diagnoses = (paperMeta?.diagnoses ?? []).map((entry, index) => ({
                      ...entry,
                      key: `${entry.code}:${index}`,
                    }))
                    const vitals = paperMeta?.vitalSigns
                    const hasExamRow = rows.some(row => row.rowId === 'physicalExamination')
                    const firstPostExamIndex = rows.findIndex(row =>
                      row.rowId === 'auxiliaryExamination'
                      || row.rowId === 'assessment'
                      || row.rowId === 'disposition'
                      || row.rowId === 'followUp',
                    )
                    const examInsertIndex = firstPostExamIndex === -1 ? rows.length : firstPostExamIndex
                    const firstConclusionIndex = rows.findIndex(row =>
                      row.rowId === 'assessment' || row.rowId === 'disposition' || row.rowId === 'followUp',
                    )
                    const diagnosisInsertIndex = firstConclusionIndex === -1 ? rows.length : firstConclusionIndex

                    const renderSignPaperRow = (row: (typeof rows)[number]) => {
                      const rowLabel = row.label
                      const rawBody = row.value ?? row.text
                      const examDisplay = row.rowId === 'physicalExamination'
                        ? resolvePaperPhysicalExamDisplay(rawBody, vitals)
                        : { bodyText: rawBody, showVitalsStrip: false }
                      const showBodyText = examDisplay.bodyText.trim().length > 0 || !examDisplay.showVitalsStrip
                      return (
                        <li key={row.rowId} className="cm-emr-row">
                          <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
                            {rowLabel !== undefined ? (
                              <span className="cm-emr-label-col">
                                <span>{rowLabel}</span>
                                <span aria-hidden="true">{zh ? '：' : ': '}</span>
                              </span>
                            ) : null}
                            <div className="flex min-w-0 flex-1 flex-col gap-1">
                              {examDisplay.showVitalsStrip ? <PaperVitalsStrip locale={locale} vitals={vitals} /> : null}
                              {showBodyText ? <span className="whitespace-pre-wrap wrap-anywhere">{examDisplay.bodyText}</span> : null}
                              <SignIssues issues={row.issues} />
                            </div>
                          </div>
                        </li>
                      )
                    }

                    const fallbackExamRow = !hasExamRow && vitals !== undefined ? (
                      <div className="cm-emr-row" key="fallback-physical-exam">
                        <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
                          <span className="cm-emr-label-col">
                            <span>{zh ? '体格检查' : 'Physical examination'}</span>
                            <span aria-hidden="true">{zh ? '：' : ': '}</span>
                          </span>
                          <PaperVitalsStrip locale={locale} vitals={vitals} />
                        </div>
                      </div>
                    ) : null

                    const preExamRows = fallbackExamRow ? rows.slice(0, examInsertIndex) : rows.slice(0, diagnosisInsertIndex)
                    const betweenExamAndDiagnosisRows = fallbackExamRow
                      ? rows.slice(examInsertIndex, diagnosisInsertIndex)
                      : []
                    const conclusionRows = rows.slice(diagnosisInsertIndex)

                    return (
                      <li
                        key={group.groupId}
                        data-preview-group-id={group.groupId}
                        aria-label={label}
                      >
                        <div className="grid items-start gap-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
                          <ClinicalSignPaperSheet
                            label={label}
                            locale={locale}
                            meta={paperMeta}
                            statusBadge={statusBadge}
                          >
                            {preExamRows.length > 0 ? (
                              <ul className="flex flex-col gap-1.5 wrap-anywhere">
                                {preExamRows.map(renderSignPaperRow)}
                              </ul>
                            ) : null}
                            {fallbackExamRow}
                            {betweenExamAndDiagnosisRows.length > 0 ? (
                              <ul className="flex flex-col gap-1.5 wrap-anywhere">
                                {betweenExamAndDiagnosisRows.map(renderSignPaperRow)}
                              </ul>
                            ) : null}
                            <PaperImpressionDiagnosisSection diagnoses={diagnoses} locale={locale} showEmpty={false} />
                            {conclusionRows.length > 0 ? (
                              <ul className="flex flex-col gap-1.5 wrap-anywhere">
                                {conclusionRows.map(renderSignPaperRow)}
                              </ul>
                            ) : null}
                            {reviewingNote?.omitted.map(item => <p className="wrap-anywhere text-muted-foreground" key={item.id}>
                              {item.label} · <del>{item.text}</del>
                            </p>)}
                            <SignIssues issues={groupIssues} />
                            {groupActions !== null ? <div className="mt-2 flex justify-end">{groupActions}</div> : null}
                          </ClinicalSignPaperSheet>
                          {reviewingNote && <NoteOrigins review={reviewingNote} zh={zh} />}
                        </div>
                      </li>
                    )
                  }
                  const prescriptionSplit = group.groupKind === 'prescription-sheet' ? group.prescriptionSplit : undefined
                  const rowsById = new Map(rows.map(row => [row.rowId, row]))
                  const groupedBuckets = prescriptionSplit !== undefined && prescriptionSplit.prescriptionCount > 1
                    ? prescriptionSplit.buckets.map(bucket => ({
                        bucket,
                        bucketRows: bucket.rowIds
                          .map(rowId => rowsById.get(rowId))
                          .filter((item): item is (typeof rows)[number] => item !== undefined),
                      }))
                    : null
                  const groupedRowIds = groupedBuckets === null
                    ? null
                    : new Set(groupedBuckets.flatMap(entry => entry.bucketRows.map(row => row.rowId)))
                  const ungroupedRows = groupedRowIds === null
                    ? rows
                    : rows.filter(row => !groupedRowIds.has(row.rowId))

                  return (
                    <li
                      key={group.groupId}
                      data-preview-group-id={group.groupId}
                      aria-label={label}
                      className={cn(
                        'flex flex-col gap-1.5 rounded-md border px-3 py-2',
                        isBlocked
                          ? 'border-destructive/40 bg-destructive/5'
                          : isWarn
                            ? 'border-warning/40 bg-warning/5'
                            : 'border-border bg-muted/20',
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{label}</span>
                          {prescriptionSplit !== undefined && prescriptionSplit.prescriptionCount > 1 ? (
                            <Badge variant="outline" className="font-mono text-xs tabular-nums">
                              {zh ? `自动拆为 ${prescriptionSplit.prescriptionCount} 张` : `${prescriptionSplit.prescriptionCount} Rx`}
                            </Badge>
                          ) : prescriptionSplit?.buckets[0]?.category === 'external' ? (
                            <Badge variant="outline" className="text-xs">{zh ? '外延处方' : 'External Rx'}</Badge>
                          ) : null}
                          {statusBadge}
                        </div>
                        {groupActions}
                      </div>

                      {prescriptionSplit !== undefined && prescriptionSplit.prescriptionCount > 1 ? (
                        <p
                          data-prescription-split-summary="true"
                          className="rounded border border-info/30 bg-info/10 px-2.5 py-1.5 text-xs text-foreground"
                        >
                          {formatPrescriptionSplitSummary(prescriptionSplit, locale)}
                        </p>
                      ) : null}

                      {rows.length === 0 && (group.groupKind === 'inpatient-order' || group.groupKind === 'inpatient-discharge') ? <p className="whitespace-pre-wrap text-xs text-muted-foreground">{Object.entries(changeset?.groups.find(item => item.groupId === group.groupId)?.payload ?? {}).filter(([key, value]) => ['reason', 'doseText', 'followUpPlan', 'dischargeSummary', 'medicationsNote', 'indication'].includes(key) && typeof value === 'string').map(([, value]) => String(value)).join(' · ')}</p> : null}
                      {groupedBuckets !== null ? (
                        <div className="flex flex-col gap-2">
                          {groupedBuckets.map(({ bucket, bucketRows }) => (
                            <div
                              key={`${bucket.category}:${bucket.batchSequence}`}
                              data-prescription-split-bucket={`${bucket.batchSequence}/${bucket.batchTotal}`}
                              className="flex flex-col gap-1 rounded border border-border/70 bg-background/70 px-2.5 py-1.5"
                            >
                              <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                <Badge variant="secondary" className="px-1.5 py-0 font-mono text-[11px] tabular-nums">
                                  {bucket.batchSequence}/{bucket.batchTotal}
                                </Badge>
                                <span>
                                  {bucket.category === 'external'
                                    ? (zh ? '国家参考外延处方' : 'External prescription')
                                    : (zh ? '本院药房处方' : 'Hospital prescription')}
                                </span>
                                <span className="tabular-nums">
                                  · {zh ? `${bucket.itemCount} 味` : `${bucket.itemCount} med(s)`}
                                </span>
                              </div>
                              {bucketRows.length > 0 ? (
                                <ul className="space-y-1 wrap-anywhere">
                                  {bucketRows.map(row => (
                                    <li key={row.rowId}>
                                      <span className="whitespace-pre-wrap">{row.text}</span>
                                      <SignIssues issues={row.issues} />
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          ))}
                          {ungroupedRows.length > 0 ? (
                            <ul className="space-y-1 wrap-anywhere">
                              {ungroupedRows.map(row => (
                                <li key={row.rowId}>
                                  <span className="whitespace-pre-wrap">{row.text}</span>
                                  <SignIssues issues={row.issues} />
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : rows.length > 0 ? (
                        <ul className="space-y-1 wrap-anywhere">
                          {rows.map(row => (
                            <li key={row.rowId}>
                              <span className="whitespace-pre-wrap">{row.text}</span>
                              <SignIssues issues={row.issues} />
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <SignIssues issues={groupIssues} />
                    </li>
                  )
                })}
              </ul>

              {requiresOverrideNote && activePreview.canSign ? (
                <div className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/5 p-2.5">
                  <span className="text-xs font-medium text-foreground">
                    {zh ? '临床放行理由（必填）' : 'Clinical override justification (required)'}
                  </span>
                  <Select
                    value={overrideReasonCode}
                    onValueChange={(value) => {
                      if (value !== null) {
                        onOverrideReasonChange(value as ClinicalOverrideReason)
                      }
                    }}
                  >
                    <SelectTrigger aria-label={zh ? '临床放行原因' : 'Override reason category'}>
                      <SelectValue>
                        {(() => {
                          const found = OVERRIDE_REASONS.find(item => item.code === overrideReasonCode)
                          return found === undefined ? overrideReasonCode : (zh ? found.zh : found.en)
                        })()}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {OVERRIDE_REASONS.map(reason => (
                        <SelectItem key={reason.code} value={reason.code}>
                          {zh ? reason.zh : reason.en}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Textarea
                    value={overrideNote}
                    rows={2}
                    placeholder={zh ? '请填写至少 4 个字的临床评估说明…' : 'Enter clinical rationale (min 4 characters)…'}
                    aria-label={zh ? '临床放行说明' : 'Clinical override note'}
                    onChange={event => onOverrideNoteChange(event.target.value)}
                  />
                </div>
              ) : null}

              {(activePreview.unadoptedAgentDraftCount > 0 || totalUnadoptedDrafts > 0) ? (
                <p className="text-xs text-muted-foreground">
                  {zh
                    ? `另有 ${Math.max(activePreview.unadoptedAgentDraftCount, totalUnadoptedDrafts)} 条未处理草稿，不会随本次签批生效。`
                    : `${Math.max(activePreview.unadoptedAgentDraftCount, totalUnadoptedDrafts)} unadopted draft(s) will remain outside this sign action.`}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}

        <AlertDialogFooter className="shrink-0 sm:flex-wrap">
          <AlertDialogCancel disabled={signPending}>
            {zh ? '返回修改' : 'Cancel'}
          </AlertDialogCancel>
          {showModalSkipButton && modalSafeSubset !== null ? (
            <Button
              type="button"
              variant="secondary"
              agentResponsibility
              data-modal-skip-blocked="true"
              disabled={modalBusy}
              onClick={onSkipBlocked}
            >
              {(() => {
                if (modalSafeSubset.droppedForPrerequisiteIds.length > 0) {
                  const safeLabels = joinGroupLabels(modalSafeSubset.safeGroupIds, signableGroups)
                  return zh ? `先核对无依赖的「${safeLabels}」` : `Review independent (${safeLabels})`
                }
                return zh
                  ? `跳过 ${modalBlockedCount} 项拦截，先核对可签的 ${modalSafeSubset.safeGroupIds.length} 组`
                  : `Skip ${modalBlockedCount} blocked, review ${modalSafeSubset.safeGroupIds.length} ready`
              })()}
            </Button>
          ) : null}
          <AlertDialogAction
            data-agent-confirm
            disabled={
              activePreview === null
              || !namesReady
              || conflicts > 0
              || !activePreview.canSign
              || !overrideReady
              || modalBusy
            }
            onClick={onExecuteSign}
          >
            {conflicts > 0 ? (zh ? `还差：处理 ${conflicts} 处冲突` : `Resolve ${conflicts} conflicts`) : signPending
              ? (zh ? '签批中…' : 'Signing…')
              : activePreview?.reportReview
                ? zh ? `复核 ${activePreview.reportReview.reports.length} 份报告并${signLabel}`
                  : `Review ${activePreview.reportReview.reports.length} reports and ${signLabel}`
                : signLabel ?? (zh ? '确认签批' : 'Confirm sign')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
