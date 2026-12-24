import { ListRowFieldDrafts } from '../clinical-proposal/index.ts'
import { investigationProgress } from '../diagnostics/index.ts'
import {
  serviceIndicationBatchItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetSignPreviewResult,
  type ServiceIndicationBatchItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { DoctorCaseDetail, ExaminationRequest, ExaminationServiceSnapshot } from '@clinmesh/contracts/his'
import { investigationOrderSetEdits } from './outpatient-order-set-edits.ts'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useExaminationServices } from './outpatient-reference-queries.ts'
import { ApiClientError } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InvestigationBilling, InvestigationPrice } from '../billing-drg/index.ts'
import { PendingIndicationLine } from '../cds/index.ts'
import {
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  filterSafeAgentDrafts,
  findOpenDraftGroup,
  latestTurnIdInGroup,
  resolveListRowDisplayDrafts,
  type ClinicalChangesetController,
} from '../clinical-proposal/index.ts'
import {
  ExaminationReportText,
  outpatientInvestigationErrorMessage,
  type OutpatientInvestigationActionContext,
} from '../diagnostics/index.ts'
import { OrderSetSelectorBar } from '../pharmacy/index.ts'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import {
  InlineCatalogAddRow,
  type InlineCatalogOption,
  type InlineQuickChipItem,
} from './inline-order-grid.tsx'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'
import {
  DEFAULT_INLINE_INDICATION_EN,
  DEFAULT_INLINE_INDICATION_ZH,
  HighFrequencyInvestigationMatrix,
  InlineIndicationTextCell,
  InlineInvestigationTable,
  formatInlinePriceFen,
  type InlineInvestigationAdoptedRow,
  type InlineInvestigationAgentRow,
  type InvestigationMatrixGroup,
  type InvestigationMatrixItem,
  type SpecimenFooterEntry,
} from './outpatient-inline-investigation-grid.tsx'

function parseAdoptedExamItems(rawItems: unknown): ServiceIndicationBatchItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: ServiceIndicationBatchItem[] = []
  for (const raw of rawItems) {
    const parsed = serviceIndicationBatchItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items
}

function parseAgentExamItem(draft: ChangesetAgentDraftEntry): ServiceIndicationBatchItem | undefined {
  if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return undefined
  const rec = draft.value as Record<string, unknown>
  const rowId = typeof rec.rowId === 'string' && rec.rowId.trim().length > 0
    ? rec.rowId.trim()
    : draft.rowId ?? buildSafeChangesetRowId('exam-agent', draft.draftId)
  const parsed = serviceIndicationBatchItemSchema.safeParse({ ...rec, rowId })
  return parsed.success ? parsed.data : undefined
}

export function ExaminationPage({
  detail,
  locale,
  readOnly: propReadOnly,
  active,
  elementId,
  actionContext,
  changesetController: propChangesetController,
  orderGate,
  previewResult: propPreviewResult,
  recommendationScope,
  selectedRequestId,
  onSelectRequest,
}: {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  readOnly: boolean
  active: boolean
  elementId: string
  actionContext: OutpatientInvestigationActionContext | undefined
  changesetController?: ClinicalChangesetController | undefined
  previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  recommendationScope?: string | undefined
  selectedRequestId?: string | undefined
  onSelectRequest: (id: string) => void
}) {
  const zh = locale === 'zh-CN'
  const state = detail.examinationRequests
  const messages = getWorkspaceMessages(locale)
  const changesetContext = useOutpatientChangeset()
  const controller = propChangesetController ?? changesetContext?.controller
  const previewResult = propPreviewResult ?? changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)
  const readOnly = propReadOnly || !clinicalProposalEnabled || controller === undefined

  const examGroup = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'examination')
  const previewGroup = examGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === examGroup.groupId)

  const adoptedItems = useMemo(() => parseAdoptedExamItems(examGroup?.payload.items), [examGroup?.payload.items])
  const safeDrafts = useMemo(
    () => resolveListRowDisplayDrafts(examGroup),
    [examGroup],
  )
  const unadoptedCount = countSafeUnadoptedDraftsInGroup(examGroup)

  const requests = state?.requests ?? []
  const hasReturnedReports = requests.some(request => request.report !== undefined)
  const [matrixOpen, setMatrixOpen] = useState(!hasReturnedReports)
  const [searchInput, setSearchInput] = useState('')
  const [notice, setNotice] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const previousCaseIdRef = useRef(detail.caseId)
  useEffect(() => {
    if (previousCaseIdRef.current !== detail.caseId) {
      previousCaseIdRef.current = detail.caseId
      setSearchInput('')
      setNotice('')
      setEditError(null)
    }
  }, [detail.caseId])

  const catalog = useExaminationServices(detail.caseId, active && !readOnly)
  const catalogEntries = catalog.data?.items ?? []
  const serviceById = useMemo(
    () => new Map(catalogEntries.map(item => [item.service.id, item.service])),
    [catalogEntries],
  )
  const adoptedByServiceId = useMemo(
    () => new Map(adoptedItems.map(item => [item.serviceId, item])),
    [adoptedItems],
  )

  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const upsertExamination = async (
    serviceId: string,
    indication: string,
    expectedRev?: number,
  ): Promise<{ readonly ok: boolean; readonly conflict?: boolean }> => {
    if (controller === undefined || readOnly || indication.trim().length < 2) return { ok: false }
    const existing = adoptedByServiceId.get(serviceId)
    if (existing === undefined) {
      const entry = catalogEntries.find(item => item.service.id === serviceId)
      if (entry !== undefined && !entry.available) return { ok: false }
    }
    if (adoptedItems.length >= 8 && existing === undefined) {
      setNotice(zh ? '最多保留 8 项，请先签批或移除项目。' : 'Keep at most eight examinations; sign or remove one first.')
      return { ok: false }
    }
    setEditError(null)
    setNotice('')
    const rowId = existing?.rowId ?? buildSafeChangesetRowId('exam', serviceId)
    try {
      await controller.enqueueEdit([
        {
          groupKind: 'investigation-batch',
          investigationKind: 'examination',
          action: 'patch',
          operations: [
            {
              kind: 'upsert-row',
              fieldPath: 'investigation.items',
              rowId,
              value: {
                rowId,
                serviceId,
                indication: indication.trim(),
              },
            },
          ],
        },
      ], expectedRev === undefined ? undefined : { expectedRev })
      return { ok: true }
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      return { ok: false, conflict: error instanceof ApiClientError && error.status === 409 }
    }
  }

  const removeExaminationRow = async (rowId: string) => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    setNotice('')
    const remaining = adoptedItems.filter(item => item.rowId !== rowId)
    try {
      await controller.enqueueEdit([
        remaining.length === 0 && unadoptedCount === 0
          ? { groupKind: 'investigation-batch', investigationKind: 'examination', action: 'discard-group' }
          : {
              groupKind: 'investigation-batch',
              investigationKind: 'examination',
              action: 'patch',
              operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId }],
            },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const discardAllExaminations = async () => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    setNotice('')
    try {
      await controller.enqueueEdit([
        { groupKind: 'investigation-batch', investigationKind: 'examination', action: 'discard-group' },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const handleApplyOrderSet = (draft: OrderSetDraft) => {
    if (controller === undefined || readOnly) {
      return { addedCount: 0, reviewCount: 0 }
    }
    const { edits, laboratory, examination, removedCount, reviewCount } = investigationOrderSetEdits(draft, 'examination', controller.changeset)
    const examAdded = examination.length
    const labAdded = laboratory.length

    if (edits.length > 0) {
      setEditError(null)
      void controller.enqueueEdit(edits).catch((error) => {
        setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      })
    }

    return {
      addedCount: examAdded,
      ...(labAdded > 0
        ? { extraNote: zh ? `同时向「检验」待签批清单加入 ${labAdded} 项` : `Also added ${labAdded} item(s) to Laboratory` }
        : {}),
      removedCount,
      reviewCount,
    }
  }

  const defaultIndication = zh ? DEFAULT_INLINE_INDICATION_ZH : DEFAULT_INLINE_INDICATION_EN

  const matrixGroups = useMemo<InvestigationMatrixGroup[]>(() => {
    if (catalogEntries.length === 0) return []
    const items: InvestigationMatrixItem[] = catalogEntries.map(({ available, service }) => {
      const checked = adoptedByServiceId.has(service.id)
      return {
        id: service.id,
        kind: 'examination',
        name: service.name,
        code: service.code,
        checked,
        priceFen: service.outpatientBilling?.priceFen,
        disabled: !available || (!checked && adoptedItems.length >= 8),
        disabledReason: !available ? (zh ? '本院当前未开展' : 'Not currently available') : undefined,
      }
    })
    return [{
      id: 'exam-common',
      title: zh ? '高频功能检查' : 'Functional examinations',
      items,
    }]
  }, [adoptedByServiceId, adoptedItems.length, catalogEntries, zh])

  const handleToggleMatrixItem = (tile: InvestigationMatrixItem) => {
    if (readOnly || mutationPending) return
    const existing = adoptedByServiceId.get(tile.id)
    if (existing !== undefined) {
      void removeExaminationRow(existing.rowId)
      return
    }
    void upsertExamination(tile.id, defaultIndication)
  }

  const autocompleteOptions = useMemo<InlineCatalogOption<{ available: boolean; service: ExaminationServiceSnapshot }>[]>(() => {
    const trimmed = searchInput.trim()
    const filtered = trimmed === ''
      ? catalogEntries
      : catalogEntries.filter(({ service }) => matchesInlineCatalogQuery(trimmed, [
          service.name,
          service.code,
          service.bodySite,
          service.method,
          service.department,
          service.modality,
        ]))
    return filtered.map((entry) => {
      const alreadyAdded = adoptedByServiceId.has(entry.service.id)
      return {
        id: entry.service.id,
        label: entry.service.name,
        code: entry.service.code,
        secondary: `${entry.service.department} · ${entry.service.bodySite}`,
        trailing: entry.service.outpatientBilling !== undefined ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {formatInlinePriceFen(entry.service.outpatientBilling.priceFen)}
          </span>
        ) : undefined,
        badge: !entry.available
          ? { text: zh ? '本院当前未开展' : 'Unavailable', variant: 'warning' }
          : alreadyAdded
            ? { text: zh ? '已加入' : 'Added', variant: 'secondary' }
            : undefined,
        disabled: !entry.available || alreadyAdded,
        item: entry,
      }
    })
  }, [adoptedByServiceId, catalogEntries, searchInput, zh])

  const quickStripItems = useMemo<InlineQuickChipItem[]>(() => (
    catalogEntries
      .filter(entry => entry.available && !adoptedByServiceId.has(entry.service.id))
      .slice(0, 6)
      .map(entry => ({
        id: entry.service.id,
        label: entry.service.name,
        disabled: adoptedItems.length >= 8,
      }))
  ), [adoptedByServiceId, adoptedItems.length, catalogEntries])

  const safeGroupDrafts = examGroup === undefined ? [] : filterSafeAgentDrafts(examGroup.groupKind, examGroup.agentDrafts)
  const agentAddRows: InlineInvestigationAgentRow[] = safeDrafts
    .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
    .flatMap((draft) => {
      const parsed = parseAgentExamItem(draft)
      if (parsed === undefined) return []
      const svc = serviceById.get(parsed.serviceId)
      return [{
        draft,
        rowId: parsed.rowId,
        kind: 'examination' as const,
        title: svc?.name ?? parsed.serviceId,
        subtitle: parsed.indication,
        extra: svc ? <InvestigationPrice locale={locale} presentation="inline" price={svc.outpatientBilling} /> : null,
        issues: extractRowIssues({ rowId: parsed.rowId, draft, previewGroup }),
        onAdopt: (confirmStale: boolean) => {
          if (examGroup !== undefined) {
            controller?.adoptMutation.mutate({
              scope: 'entry',
              groupId: examGroup.groupId,
              draftId: draft.draftId,
              ...(confirmStale ? { confirmStale: true } : {}),
            })
          }
        },
        onDismiss: () => {
          if (examGroup) controller?.dismissDraft(examGroup.groupId, draft.draftId)
        },
      }]
    })

  const incompleteDrafts = safeGroupDrafts.filter(draft => draft.precheck.status === 'blocked'
    || (draft.kind === 'list-add' && !agentAddRows.some(row => row.draft.draftId === draft.draftId)))
  const availableDrafts = safeGroupDrafts.filter(draft => !incompleteDrafts.includes(draft))
  const eligibleDrafts = availableDrafts.filter(draft => !draft.stale && !draft.committedRow)
  const visibleAgentAddRows = agentAddRows.filter(row => availableDrafts.some(draft => draft.draftId === row.draft.draftId))
  const expiredRemovals = availableDrafts.filter(draft => draft.kind === 'list-remove' && draft.committedRow)
  const removeDraftByRowId = new Map<string, ChangesetAgentDraftEntry>()
  for (const draft of availableDrafts) {
    if (draft.kind === 'list-remove' && !draft.committedRow && draft.rowId !== undefined) {
      removeDraftByRowId.set(draft.rowId, draft)
    }
  }
  const latestTurnId = latestTurnIdInGroup(examGroup)
  const adoptionError = examGroup && controller?.adoptMutation.variables?.groupId === examGroup.groupId
    ? controller.adoptMutation.error?.message
    : undefined

  const adoptedRows: InlineInvestigationAdoptedRow[] = adoptedItems.map((item) => {
    const svc = serviceById.get(item.serviceId)
    const title = svc?.name ?? item.serviceId
    const removeDraft = removeDraftByRowId.get(item.rowId)
    return {
      rowId: item.rowId,
      kind: 'examination',
      title,
      code: svc?.code,
      specimenText: svc?.department ?? (zh ? '功能检查' : 'Functional exam'),
      tatOrMethodText: svc?.bodySite,
      priceNode: svc?.outpatientBilling ? (
        <InvestigationPrice locale={locale} presentation="inline" price={svc.outpatientBilling} />
      ) : undefined,
      indicationNode: readOnly ? (
        <span className="text-xs text-muted-foreground break-words">{item.indication}</span>
      ) : (
        <InlineIndicationTextCell
          changesetRev={controller?.changeset?.rev ?? 0}
          disabled={mutationPending}
          itemName={title}
          locale={locale}
          onCommit={(next, opts) => upsertExamination(item.serviceId, next, opts.expectedRev)}
          value={item.indication}
        />
      ),
      extra: (
        <>
          <ListRowFieldDrafts group={examGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={previewGroup} />
          <PendingIndicationLine
            catalogItemId={item.serviceId}
            revision={detail.encounter.versionId}
            scope={recommendationScope}
            target={{ caseId: detail.caseId, kind: 'outpatient' }}
          />
        </>
      ),
      previewGroup,
      removeDraft,
      onRemove: () => { void removeExaminationRow(item.rowId) },
      onAdoptRemove: removeDraft === undefined ? undefined : (confirmStale: boolean) => {
        if (examGroup !== undefined) {
          controller?.adoptMutation.mutate({
            scope: 'entry',
            groupId: examGroup.groupId,
            draftId: removeDraft.draftId,
            ...(confirmStale ? { confirmStale: true } : {}),
          })
        }
      },
      onDismissRemove: removeDraft === undefined ? undefined : () => {
        if (examGroup) controller?.dismissDraft(examGroup.groupId, removeDraft.draftId)
      },
    }
  })

  const footerEntries: SpecimenFooterEntry[] = adoptedItems.map((item) => {
    const svc = serviceById.get(item.serviceId)
    return {
      id: item.rowId,
      kind: 'examination',
      departmentLabel: svc?.department ?? (zh ? '功能检查' : 'Functional exam'),
      priceFen: svc?.outpatientBilling?.priceFen,
    }
  })

  const selected = requests.find(item => item.id === selectedRequestId) ?? requests[0]
  const label = (request: ExaminationRequest) => investigationProgress(request, actionContext, locale).statusLabel

  const addRowControl = (
    <InlineCatalogAddRow
      agentResponsibility
      catalogType="investigation"
      disabled={mutationPending}
      emptyText={zh ? '没有匹配的功能检查' : 'No matching functional examinations'}
      errorMessage={catalog.isError ? getWorkspaceErrorMessage(catalog.error, messages) : null}
      headerHint={zh ? '功能检查目录（拼音 / 名称 / 部位）' : 'Functional examination catalog'}
      inputAriaLabel={zh ? '搜索并添加功能检查' : 'Search and add functional examination'}
      items={autocompleteOptions}
      loading={catalog.isFetching}
      onRetry={() => { void catalog.refetch() }}
      onSelect={async entry => entry.available ? (await upsertExamination(entry.service.id, defaultIndication)).ok : false}
      onValueChange={setSearchInput}
      placeholder={zh ? '输入检查名称、拼音或部位，回车加入后行内填指征…' : 'Search examination name or site, Enter to add…'}
      retryLabel={zh ? '重试' : 'Retry'}
      value={searchInput}
    />
  )

  return (
    <section className="min-w-0" data-changeset-section="examination" id={elementId} tabIndex={-1}>
      <InvestigationRequestWorkspace
        entry={
          readOnly ? null : (
            <div className="flex min-w-0 flex-col gap-2.5">
              <OrderSetSelectorBar
                collapsible
                disabled={readOnly || mutationPending}
                excludeKinds={['medication']}
                itemKinds={['examination']}
                locale={locale}
                onApply={handleApplyOrderSet}
                target={{ caseId: detail.caseId, scope: 'outpatient' }}
              />
              {matrixOpen && matrixGroups.length > 0 ? (
                <HighFrequencyInvestigationMatrix
                  disabled={mutationPending}
                  groups={matrixGroups}
                  locale={locale}
                  onToggle={handleToggleMatrixItem}
                />
              ) : null}
            </div>
          )
        }
        locale={locale}
        onSelectRequest={onSelectRequest}
        pending={
          <section
            aria-label={zh ? '待签批功能检查' : 'Pending functional examinations'}
            className="flex min-w-0 flex-col gap-2.5"
            data-changeset-investigation="examination"
          >
            <InlineInvestigationTable
              addRowControl={addRowControl}
              adoptedRows={adoptedRows}
              agentAddRows={visibleAgentAddRows}
              capCountText={zh ? `待签 ${adoptedItems.length} / 8` : `${adoptedItems.length} / 8 pending`}
              emptyText={zh ? '暂无待签批功能检查' : 'No pending functional examination'}
              errorMessage={editError ?? adoptionError ?? (catalog.isError ? getWorkspaceErrorMessage(catalog.error, messages) : null)}
              expiredRemovals={expiredRemovals}
              footerEntries={footerEntries}
              incompleteDrafts={incompleteDrafts}
              locale={locale}
              matrixOpen={matrixOpen}
              matrixToggleAvailable={matrixGroups.length > 0}
              notice={notice}
              onAdoptAll={() => {
                if (examGroup && eligibleDrafts.length > 0) {
                  controller?.adoptMutation.mutate({
                    scope: 'section',
                    groupId: examGroup.groupId,
                    draftIds: eligibleDrafts.map(draft => draft.draftId),
                  })
                }
              }}
              onDiscardAll={() => { void discardAllExaminations() }}
              onDismissExpiredRemoval={draft => { if (examGroup) controller?.dismissDraft(examGroup.groupId, draft.draftId) }}
              onDismissIncomplete={draft => { if (examGroup) controller?.dismissDraft(examGroup.groupId, draft.draftId) }}
              onQuickPick={id => { void upsertExamination(id, defaultIndication) }}
              onToggleMatrix={() => setMatrixOpen(current => !current)}
              onUndoTurn={turnId => { controller?.dismissMutation.mutate({ mode: 'turn', turnId }) }}
              pending={mutationPending}
              quickItems={quickStripItems}
              readOnly={readOnly}
              sectionDraftToolbarProps={{
                adoptAllLabel: eligibleDrafts.every(draft => draft.kind === 'list-add') ? (zh ? '全部加入' : 'Add all') : (zh ? '全部采纳' : 'Adopt all'),
                hasNonStaleDrafts: eligibleDrafts.length > 0,
                latestTurnId,
                unadoptedCount: eligibleDrafts.length,
              }}
            />
            {readOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} />}
          </section>
        }
        requests={requests.map(request => ({
          id: request.id,
          title: request.service.name,
          ...investigationProgress(request, actionContext, locale),
          inProgress: ['issued', 'accepted', 'in-progress'].includes(request.status),
        }))}
        selectedRequestId={selected?.id}
      >
        {selected ? (
          <div className="flex flex-col gap-3">
            <h4>{selected.service.name}</h4>
            <p>
              {selected.indication} · {label(selected)}
            </p>
            {selected.billing ? <InvestigationBilling billing={selected.billing} locale={locale} /> : null}
            {selected.generationError ? (
              <Alert variant="destructive">
                <AlertTitle>{zh ? '未取得报告' : 'No report'}</AlertTitle>
                <AlertDescription>
                  {outpatientInvestigationErrorMessage(selected.generationError.code, locale)}
                </AlertDescription>
              </Alert>
            ) : null}
            {selected.report ? <ExaminationReportText outpatient locale={locale} report={selected.report} /> : null}
            {actionContext?.onRead && selected.report && <Button size="sm" variant="outline"
              onClick={() => actionContext.onRead?.(selected.report!.diagnosticReportId)}>{locale === 'zh-CN' ? '阅读' : 'Read'}</Button>}
            {selected.previousReports.length === 0 ? null : (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted-foreground">
                  {zh ? `历史报告 · ${selected.previousReports.length}` : `Earlier reports · ${selected.previousReports.length}`}
                </summary>
                <div className="mt-2 flex flex-col gap-3 border-t pt-2">
                  {selected.previousReports.map(previous => (
                    <ExaminationReportText outpatient key={previous.diagnosticReportId} report={previous} locale={locale} />
                  ))}
                </div>
              </details>
            )}
          </div>
        ) : (
          <p>{zh ? '尚未开立功能检查' : 'No functional examination issued'}</p>
        )}
      </InvestigationRequestWorkspace>
    </section>
  )
}
