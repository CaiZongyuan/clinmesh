import { resolveLaboratorySpecimenContainer } from '@clinmesh/core/laboratory-specimen-container'
import { labDraftEdit, parseAdoptedLabItems } from './laboratory-draft.ts'
import { useLaboratoryReferences } from './outpatient-reference-queries.ts'
import { investigationProgress } from '../diagnostics/index.ts'
import { type OutpatientInvestigationActionContext } from '../diagnostics/index.ts'
import { ListRowFieldDrafts } from '../clinical-proposal/index.ts'
import {
  laboratoryBatchItemSchema,
  type ChangesetAgentDraftEntry,
  type LaboratoryBatchItem,
} from '@clinmesh/contracts/clinical-proposal'
import type {
  CaseLaboratoryCatalogSearch,
  ClinicalCatalog,
  DoctorCaseDetail,
  LaboratoryReport,
  LaboratoryRequest,
  LaboratorySpecimenContainer,
} from '@clinmesh/contracts/his'
import { investigationOrderSetEdits } from './outpatient-order-set-edits.ts'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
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
import { FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import {
  CheckIcon,
  CircleAlertIcon,
  FlaskConicalIcon,
  RefreshCwIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { indicationLabel, outpatientInvestigationErrorMessage } from '../diagnostics/index.ts'

export { indicationLabel }
import { OrderSetSelectorBar } from '../pharmacy/index.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { formatLaboratoryPrice } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { OutpatientOrderGateGuidance, resolveOutpatientOrderPrerequisiteGate, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import type { ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { DoctorDraftField as Field, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import { InvestigationBilling, InvestigationPrice } from '../billing-drg/index.ts'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import { PendingIndicationLine } from '../cds/index.ts'
import {
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  filterSafeAgentDrafts,
  findOpenDraftGroup,
  latestTurnIdInGroup,
  resolveListRowDisplayDrafts,
} from '../clinical-proposal/index.ts'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { OutpatientPackSuggestionsSection } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import { collectExcludedQuickLabIds } from './pack-suggestion-model.ts'
import {
  InlineCatalogAddRow,
  InlineCellPillPopover,
  type InlineCatalogOption,
  type InlineQuickChipItem,
} from './inline-order-grid.tsx'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'
import {
  HighFrequencyInvestigationMatrix,
  InlineInvestigationTable,
  SpecimenCapDot,
  formatInlinePriceFen,
  resolveLabMatrixGroupKey,
  type InlineInvestigationAdoptedRow,
  type InlineInvestigationAgentRow,
  type InvestigationMatrixGroup,
  type InvestigationMatrixItem,
  type SpecimenFooterEntry,
} from './outpatient-inline-investigation-grid.tsx'

export interface LaboratoryPageActions {
  correct: {
    allowed: boolean
    error: Error | null
    lastRequestId?: string
    onSubmit: (request: LaboratoryRequest, input: LaboratoryReportCorrectionInput) => void
    pending: boolean
    pendingRequestId?: string
    successRequestId?: string
  }
  deleteDraft: {
    error: Error | null
    onSubmit: () => void
    pending: boolean
    success?: {
      caseId: string
      draftVersion: number
    }
  }
  issue: {
    error: Error | null
    onSubmit: () => void
    pending: boolean
    successRequestId?: string | undefined
  }
  save: {
    error: Error | null
    /** override 供弹窗确认直写：受控值此刻尚未完成重渲染，渲染闭包读到的还是旧值。 */
    onSubmit: (override?: { catalogItemId: string; indicationCode: string }) => void
    pending: boolean
  }
}

export interface LaboratoryReportCorrectionInput {
  conclusion: string
  reason: string
  results: Array<{ code: string; value: number }>
}

type WorkspaceMessages = ReturnType<typeof getWorkspaceMessages>

function ErrorAlert({ message, title }: { message: string; title: string }): React.JSX.Element {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

type LabReferenceItem = CaseLaboratoryCatalogSearch['items'][number]

interface CachedLabDisplay {
  readonly allowedIndicationCodes?: readonly string[] | undefined
  readonly code?: string | undefined
  readonly display: string
  readonly outpatientBilling?: ClinicalCatalog['laboratory'][number]['outpatientBilling'] | undefined
  readonly specimen?: { readonly code?: string | undefined; readonly display?: string | undefined } | undefined
  readonly specimenContainer?: LaboratorySpecimenContainer | null | undefined
  readonly tatMinutes?: number | undefined
}

export function LaboratoryPage({
  active = true,
  actionContext,
  actions,
  catalogError,
  catalogPending,
  detail,
  elementId,
  indicationCode,
  issueLegacyOrderError,
  issueLegacyOrderPending,
  laboratoryCatalog,
  laboratoryItemId,
  locale,
  messages,
  onIndicationChange,
  onIssueLegacyOrder,
  onLaboratoryItemChange,
  readOnly,
  referenceSearch,
  recommendationRevision,
  recommendationScope,
  selectedReportId,
  selectedRequestId,
  onSelectRequest,
  orderGate,
  showCorrection,
}: {
  active?: boolean | undefined
  actionContext?: OutpatientInvestigationActionContext | undefined
  editDraft?: boolean | undefined
  actions: LaboratoryPageActions
  catalogError: Error | null
  catalogPending: boolean
  detail: DoctorCaseDetail
  elementId: string
  indicationCode: string
  issueLegacyOrderError: Error | null
  issueLegacyOrderPending: boolean
  laboratoryCatalog: ClinicalCatalog['laboratory']
  laboratoryItemId: string
  locale: WorkspaceLocale
  messages: WorkspaceMessages
  onIndicationChange: (value: string) => void
  onIssueLegacyOrder: () => void
  onLaboratoryItemChange: (value: string) => void
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  readOnly: boolean
  referenceSearch: ReferenceCatalogSearches['laboratory']
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  selectedReportId?: string | undefined
  selectedRequestId?: string | undefined
  onSelectRequest?: ((id: string) => void) | undefined
  showCorrection: boolean
}): React.JSX.Element {
  const effectiveOrderGate = orderGate ?? resolveOutpatientOrderPrerequisiteGate(detail)
  const firstVisitDraft = detail.drafts?.firstVisit
  const laboratoryItems = laboratoryCatalog.map(item => ({
    label: `${locale === 'zh-CN' ? item.nameZh : item.nameEn} · ${item.priceFen === undefined ? (locale === 'zh-CN' ? '未配置价格' : 'Price unavailable') : formatLaboratoryPrice(item.priceFen, locale)}`,
    value: item.id,
  }))
  const indicationItems = laboratoryCatalog
    .find(item => item.id === laboratoryItemId)
    ?.allowedIndicationCodes.map(code => ({
      label: indicationLabel(code, messages),
      value: code,
    })) ?? []
  const legacyLaboratoryOrder = readOnly
    || detail.consultation !== undefined
    || detail.status !== 'first-visit'
    ? null
    : (
        <section aria-labelledby="laboratory-order-heading" className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold" id="laboratory-order-heading">{messages.laboratoryOrder}</h3>
          {catalogPending ? <Skeleton className="h-20 w-full" /> : catalogError !== null ? (
            <ErrorAlert
              message={getWorkspaceErrorMessage(catalogError, messages)}
              title={getWorkspaceErrorTitle(catalogError, messages, messages.consultationUnavailable)}
            />
          ) : (
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="laboratory-item">{messages.laboratoryItem}</FieldLabel>
                <WorkspaceSelect
                  id="laboratory-item"
                  items={laboratoryItems}
                  onValueChange={value => onLaboratoryItemChange(value ?? '')}
                  value={laboratoryItemId}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="laboratory-indication">{messages.laboratoryIndication}</FieldLabel>
                <WorkspaceSelect
                  id="laboratory-indication"
                  items={indicationItems}
                  onValueChange={value => onIndicationChange(value ?? '')}
                  value={indicationCode}
                />
              </Field>
              <div className="flex justify-end">
                <Button
                  data-agent-confirm={messages.issueLaboratoryOrder}
                  disabled={firstVisitDraft === undefined || issueLegacyOrderPending}
                  onClick={onIssueLegacyOrder}
                  type="button"
                >
                  <FlaskConicalIcon data-icon="inline-start" />
                  {messages.issueLaboratoryOrder}
                </Button>
              </div>
              {issueLegacyOrderError === null ? null : (
                <ErrorAlert
                  message={getWorkspaceErrorMessage(issueLegacyOrderError, messages)}
                  title={getWorkspaceErrorTitle(issueLegacyOrderError, messages, messages.operationFailed)}
                />
              )}
            </FieldGroup>
          )}
        </section>
      )
  const awaitingReport = readOnly || detail.status !== 'awaiting-report' ? null : (
    <Alert>
      <RefreshCwIcon aria-hidden="true" />
      <AlertTitle>{messages.awaitingLisReport}</AlertTitle>
      <AlertDescription>{messages.awaitingLisReportDescription}</AlertDescription>
    </Alert>
  )

  return (
    <div className="@container/laboratory">
      <div id={elementId} tabIndex={-1}>
        {detail.consultation === undefined ? (
          <div className="grid min-w-0 gap-5 @2xl/laboratory:grid-cols-[minmax(18rem,0.8fr)_minmax(0,1.2fr)]">
            <div>{legacyLaboratoryOrder}</div>
            <section aria-labelledby="legacy-laboratory-results-heading" className="flex min-w-0 flex-col gap-3">
              <h3 className="text-sm font-semibold" id="legacy-laboratory-results-heading">{messages.laboratoryResults}</h3>
              {detail.report === undefined ? null : (
                <LaboratoryReportView locale={locale} messages={messages} report={detail.report} />
              )}
              {awaitingReport}
              {detail.report === undefined && awaitingReport === null ? (
                <p className="text-sm text-muted-foreground">{messages.noLaboratoryRequests}</p>
              ) : null}
            </section>
          </div>
        ) : catalogPending ? <Skeleton className="h-72 w-full" /> : catalogError !== null ? (
          <ErrorAlert
            message={getWorkspaceErrorMessage(catalogError, messages)}
            title={getWorkspaceErrorTitle(catalogError, messages, messages.consultationUnavailable)}
          />
        ) : (
          <LaboratoryRequestEditor
            actionContext={actionContext}
            active={active}
            actions={actions}
            caseId={detail.caseId}
            encounter={detail.encounter}
            examDraftVersion={detail.examinationRequests?.draftVersion ?? 0}
            catalog={laboratoryCatalog}
            indicationCode={indicationCode}
            key={`laboratory-request:${detail.caseId}`}
            laboratoryItemId={laboratoryItemId}
            locale={locale}
            messages={messages}
            onIndicationChange={onIndicationChange}
            onLaboratoryItemChange={onLaboratoryItemChange}
            readOnly={readOnly}
            referenceSearch={referenceSearch}
            recommendationRevision={recommendationRevision}
            recommendationScope={recommendationScope}
            selectedReportId={selectedReportId}
            selectedRequestId={selectedRequestId}
            onSelectRequest={onSelectRequest}
            orderGate={effectiveOrderGate}
            showCorrection={showCorrection}
            state={detail.laboratoryRequests}
          />
        )}
      </div>
    </div>
  )
}

function parseAgentLabItem(draft: ChangesetAgentDraftEntry): LaboratoryBatchItem | undefined {
  if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return undefined
  const rec = draft.value as Record<string, unknown>
  const rowId = typeof rec.rowId === 'string' && rec.rowId.trim().length > 0
    ? rec.rowId.trim()
    : draft.rowId ?? buildSafeChangesetRowId('lab-agent', draft.draftId)
  const parsed = laboratoryBatchItemSchema.safeParse({ ...rec, rowId })
  return parsed.success ? parsed.data : undefined
}

function LaboratoryRequestEditor({
  active,
  actionContext,
  actions,
  caseId,
  catalog,
  locale,
  messages,
  orderGate,
  readOnly: propReadOnly,
  referenceSearch,
  recommendationRevision,
  recommendationScope,
  selectedReportId,
  selectedRequestId,
  onSelectRequest,
  showCorrection,
  state,
}: {
  active: boolean
  actionContext?: OutpatientInvestigationActionContext | undefined
  actions: LaboratoryPageActions
  caseId: string
  encounter: DoctorCaseDetail['encounter']
  examDraftVersion: number
  catalog: ClinicalCatalog['laboratory']
  indicationCode: string
  laboratoryItemId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onIndicationChange: (value: string) => void
  onLaboratoryItemChange: (value: string) => void
  orderGate: OutpatientOrderPrerequisiteGate
  readOnly: boolean
  referenceSearch: ReferenceCatalogSearches['laboratory']
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  selectedReportId?: string | undefined
  selectedRequestId?: string | undefined
  onSelectRequest?: ((id: string) => void) | undefined
  showCorrection: boolean
  state: DoctorCaseDetail['laboratoryRequests']
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const dismissDraftItem = useDoctorDraftItemEdit()
  const changesetContext = useOutpatientChangeset()
  const controller = changesetContext?.controller
  const previewResult = changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)
  const readOnly = propReadOnly || !clinicalProposalEnabled || controller === undefined

  const labGroup = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'laboratory')
  const previewGroup = labGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === labGroup.groupId)

  const adoptedItems = useMemo(() => parseAdoptedLabItems(labGroup?.payload.items), [labGroup?.payload.items])
  const safeDrafts = useMemo(
    () => resolveListRowDisplayDrafts(labGroup),
    [labGroup],
  )
  const unadoptedCount = countSafeUnadoptedDraftsInGroup(labGroup)

  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const displayCacheRef = useRef<Map<string, CachedLabDisplay>>(new Map())

  const unresolvedLabIds = useMemo(() => {
    const knownInSearch = new Set((referenceSearch.data?.items ?? []).map(item => item.id))
    const ids = [...adoptedItems.map(item => item.catalogItemId), ...safeDrafts.flatMap(draft => {
      const item = parseAgentLabItem(draft)
      return item === undefined ? [] : [item.catalogItemId]
    })]
    return [...new Set(ids)].filter(id => !catalogById.has(id) && !displayCacheRef.current.has(id) && !knownInSearch.has(id)).sort()
  }, [adoptedItems, catalogById, referenceSearch.data?.items, safeDrafts])

  const hydratedLabCatalog = useLaboratoryReferences(caseId, unresolvedLabIds, active)

  const requests = state?.requests ?? []
  const hasReturnedReports = requests.some(request => request.report !== undefined)
  const [matrixOpen, setMatrixOpen] = useState(!hasReturnedReports)
  const [searchInput, setSearchInput] = useState('')
  const [searchPage, setSearchPage] = useState(1)
  const [searchOpen, setSearchOpen] = useState(false)
  const [lastSearchedQuery, setLastSearchedQuery] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const [localRequestId, setLocalRequestId] = useState<string>()
  const selectRequest = (id: string) => { setLocalRequestId(id); onSelectRequest?.(id) }
  const activeRequest = requests.find(request => request.id === (selectedRequestId ?? localRequestId)) ?? requests[0]
  const recordRef = useRef<HTMLElement>(null)

  const searchOnSearchRef = useRef(referenceSearch.onSearch)
  searchOnSearchRef.current = referenceSearch.onSearch
  const initializedRef = useRef(false)

  // Initial load of hospital laboratory catalog when the editor becomes active.
  useEffect(() => {
    if (!active || readOnly || initializedRef.current) return
    initializedRef.current = true
    if (referenceSearch.data === undefined && !referenceSearch.isFetching && !referenceSearch.isError) {
      setLastSearchedQuery('')
      setSearchPage(1)
      searchOnSearchRef.current('', 1)
    }
  }, [active, readOnly, referenceSearch.data, referenceSearch.isError, referenceSearch.isFetching])

  // Debounced remote catalog search while the inline autocomplete is open.
  useEffect(() => {
    if (!searchOpen || readOnly) return
    const trimmed = searchInput.trim()
    if (trimmed.length === 1) return
    if (lastSearchedQuery === trimmed) return
    const delay = lastSearchedQuery === null ? 0 : 250
    const timer = window.setTimeout(() => {
      setLastSearchedQuery(trimmed)
      setSearchPage(1)
      searchOnSearchRef.current(trimmed, 1)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [lastSearchedQuery, readOnly, searchInput, searchOpen])

  const referenceItems = referenceSearch.data?.items ?? []

  // Keep a stable snapshot of the unfiltered catalog for the high-frequency matrix and quick-add strip
  // so typing a filter term in the bottom combobox never wipes or pollutes them.
  const [baselineLabItems, setBaselineLabItems] = useState<readonly LabReferenceItem[]>([])
  useEffect(() => {
    const items = referenceSearch.data?.items
    if (items === undefined || items.length === 0) return
    if (searchInput.trim() === '' && (lastSearchedQuery === '' || lastSearchedQuery === null)) {
      setBaselineLabItems(items)
    }
  }, [lastSearchedQuery, referenceSearch.data?.items, searchInput])
  const matrixLabItems = baselineLabItems.length > 0 ? baselineLabItems : referenceItems

  const resolveLabDisplay = (catalogItemId: string): CachedLabDisplay => {
    const fromSearch = referenceItems.find(item => item.id === catalogItemId)
      ?? baselineLabItems.find(item => item.id === catalogItemId)
      ?? hydratedLabCatalog.data?.items.find(item => item.id === catalogItemId)
    if (fromSearch !== undefined) {
      return {
        allowedIndicationCodes: fromSearch.allowedIndicationCodes,
        code: fromSearch.referenceConcept.code,
        display: (zh ? fromSearch.nameZh : fromSearch.nameEn) ?? fromSearch.nameZh,
        outpatientBilling: fromSearch.outpatientBilling,
        specimen: fromSearch.specimen,
        specimenContainer: fromSearch.specimenContainer,
        tatMinutes: fromSearch.tatMinutes,
      }
    }
    const cached = displayCacheRef.current.get(catalogItemId)
    if (cached !== undefined) return cached
    const local = catalogById.get(catalogItemId)
    if (local !== undefined) {
      return {
        allowedIndicationCodes: local.allowedIndicationCodes,
        display: zh ? local.nameZh : local.nameEn,
        outpatientBilling: local.outpatientBilling,
      }
    }
    return { display: catalogItemId }
  }

  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const requestName = (request: LaboratoryRequest) => {
    const item = catalogById.get(request.catalogItemId)
    return (zh ? item?.nameZh : item?.nameEn)
      ?? (zh ? request.laboratoryService?.nameZh : request.laboratoryService?.nameEn)
      ?? request.referenceConcept?.display ?? request.catalogItemId
  }

  const upsertLaboratoryItem = async (
    catalogItemId: string,
    indication: string,
    meta?: CachedLabDisplay,
  ): Promise<boolean> => {
    if (controller === undefined || readOnly || mutationPending) return false
    const alreadyExists = adoptedItems.some(item => item.catalogItemId === catalogItemId)
    if (adoptedItems.length >= 8 && !alreadyExists) {
      setNotice(zh ? '最多保留 8 项，请先签批或移除项目。' : 'Keep at most eight tests; sign or remove a test first.')
      return false
    }
    if (meta !== undefined) {
      displayCacheRef.current.set(catalogItemId, meta)
    }
    const existingRow = adoptedItems.find(item => item.catalogItemId === catalogItemId)
    const rowId = existingRow?.rowId ?? buildSafeChangesetRowId('lab', catalogItemId)
    setEditError(null)
    setNotice('')
    try {
      await controller.enqueueEdit([
        {
          groupKind: 'investigation-batch',
          investigationKind: 'laboratory',
          action: 'patch',
          operations: [
            {
              kind: 'upsert-row',
              fieldPath: 'investigation.items',
              rowId,
              value: {
                rowId,
                catalogItemId,
                indicationCode: indication,
              },
            },
          ],
        },
      ])
      dismissDraftItem(catalogItemId)
      return true
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      return false
    }
  }

  const removeLabRow = async (rowId: string) => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    setNotice('')
    const remaining = adoptedItems.filter(item => item.rowId !== rowId)
    try {
      await controller.enqueueEdit([
        remaining.length === 0 && unadoptedCount === 0
          ? { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'discard-group' }
          : {
              groupKind: 'investigation-batch',
              investigationKind: 'laboratory',
              action: 'patch',
              operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId }],
            },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const discardAllLab = async () => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    setNotice('')
    try {
      await controller.enqueueEdit([
        { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'discard-group' },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const handleApplyOrderSet = (draft: OrderSetDraft) => {
    if (controller === undefined || readOnly) {
      return { addedCount: 0, reviewCount: 0 }
    }
    const { edits, laboratory, examination, removedCount, reviewCount } = investigationOrderSetEdits(draft, 'laboratory', controller.changeset)
    const labAdded = laboratory.length
    const examDisplay = examination.at(-1)?.display
    for (const candidate of laboratory) displayCacheRef.current.set(candidate.catalogItemId, {
      display: candidate.display,
      ...(candidate.outpatientBilling == null ? {} : { outpatientBilling: candidate.outpatientBilling }),
    })

    if (edits.length > 0) {
      setEditError(null)
      void controller.enqueueEdit(edits).catch((error) => {
        setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      })
    }

    return {
      addedCount: labAdded,
      ...(examDisplay === undefined
        ? {}
        : { extraNote: zh ? `已同步加入功能检查「${examDisplay}」` : `Also added functional examination "${examDisplay}"` }),
      removedCount,
      reviewCount,
    }
  }

  const adoptedByCatalogId = useMemo(
    () => new Map(adoptedItems.map(item => [item.catalogItemId, item])),
    [adoptedItems],
  )

  // Build high-frequency matrix groups from loaded hospital lab catalog items.
  const matrixGroups = useMemo<InvestigationMatrixGroup[]>(() => {
    const map = new Map<string, { title: string; items: InvestigationMatrixItem[] }>()
    for (const item of matrixLabItems.slice(0, 18)) {
      const groupMeta = resolveLabMatrixGroupKey(item, locale)
      const checked = adoptedByCatalogId.has(item.id)
      const unpriced = item.outpatientBilling === undefined
      const display = (zh ? item.nameZh : item.nameEn) ?? item.nameZh
      const entry: InvestigationMatrixItem = {
        id: item.id,
        kind: 'laboratory',
        name: display,
        code: item.referenceConcept.code,
        checked,
        capColor: groupMeta.capColor,
        priceFen: item.outpatientBilling?.priceFen,
        disabled: unpriced || (!checked && adoptedItems.length >= 8),
        disabledReason: unpriced ? (zh ? '未配置门诊价格' : 'Price unavailable') : undefined,
      }
      const bucket = map.get(groupMeta.id)
      if (bucket) bucket.items.push(entry)
      else map.set(groupMeta.id, { title: groupMeta.title, items: [entry] })
    }
    return [...map.entries()].map(([id, value]) => ({ id, title: value.title, items: value.items }))
  }, [adoptedByCatalogId, adoptedItems.length, locale, matrixLabItems, zh])

  const handleToggleMatrixItem = (tile: InvestigationMatrixItem) => {
    if (readOnly || mutationPending) return
    const existing = adoptedByCatalogId.get(tile.id)
    if (existing !== undefined) {
      void removeLabRow(existing.rowId)
      return
    }
    const svc = matrixLabItems.find(item => item.id === tile.id) ?? referenceItems.find(item => item.id === tile.id)
    if (svc === undefined || svc.outpatientBilling === undefined) return
    const indication = svc.allowedIndicationCodes[0] ?? 'clinical-evaluation'
    void upsertLaboratoryItem(svc.id, indication, {
      allowedIndicationCodes: svc.allowedIndicationCodes,
      code: svc.referenceConcept.code,
      display: (zh ? svc.nameZh : svc.nameEn) ?? svc.nameZh,
      outpatientBilling: svc.outpatientBilling,
      specimen: svc.specimen,
      specimenContainer: svc.specimenContainer,
      tatMinutes: svc.tatMinutes,
    })
  }

  // Inline autocomplete options (pinyin/name/code/specimen local filter over fetched page).
  const autocompleteOptions = useMemo<InlineCatalogOption<LabReferenceItem>[]>(() => {
    const trimmed = searchInput.trim()
    const filtered = trimmed === ''
      ? referenceItems
      : referenceItems.filter(item => matchesInlineCatalogQuery(trimmed, [
          item.nameZh,
          item.nameEn,
          item.localCode,
          item.referenceConcept.code,
          item.referenceConcept.display,
          item.specimen.display,
        ]))
    return filtered.map((item) => {
      const display = (zh ? item.nameZh : item.nameEn) ?? item.nameZh
      const container = resolveLaboratorySpecimenContainer({
        referenceCode: item.referenceConcept.code,
        specimen: item.specimen,
        specimenContainer: item.specimenContainer,
      })
      const unpriced = item.outpatientBilling === undefined
      const alreadyAdded = adoptedByCatalogId.has(item.id)
      const secondaryParts = [
        item.specimen.display,
        zh ? `${item.reportDefinition.results.length} 项指标` : `${item.reportDefinition.results.length} indicators`,
        zh ? `${item.tatMinutes} 分钟` : `${item.tatMinutes} min`,
      ]
      return {
        id: item.id,
        label: display,
        code: item.referenceConcept.code,
        secondary: secondaryParts.join(' · '),
        leading: <SpecimenCapDot capColor={container.capColor} className="size-2" />,
        trailing: item.outpatientBilling !== undefined ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {formatInlinePriceFen(item.outpatientBilling.priceFen)}
          </span>
        ) : undefined,
        badge: unpriced
          ? { text: zh ? '未配置门诊价格' : 'Price unavailable', variant: 'warning' }
          : alreadyAdded
            ? { text: zh ? '已加入' : 'Added', variant: 'secondary' }
            : undefined,
        disabled: unpriced || alreadyAdded,
        item,
      }
    })
  }, [adoptedByCatalogId, referenceItems, searchInput, zh])

  const packSupport = usePackPanelSupport({
    caseId,
    enabled: active && !propReadOnly,
    kind: 'laboratory',
    revision: recommendationRevision,
    scope: recommendationScope,
  })

  const excludedQuickLabIds = useMemo(() => collectExcludedQuickLabIds({
    adoptedIds: adoptedByCatalogId.keys(),
    agentDraftIds: safeDrafts.flatMap((draft) => {
      if (draft.kind !== 'list-add' && draft.kind !== 'fill') return []
      const parsed = parseAgentLabItem(draft)
      return parsed === undefined ? [] : [parsed.catalogItemId]
    }),
    packRows: packSupport.rows,
  }), [adoptedByCatalogId, packSupport.rows, safeDrafts])

  const quickStripItems = useMemo<InlineQuickChipItem[]>(() => (
    matrixLabItems
      .filter(item => item.outpatientBilling !== undefined && !excludedQuickLabIds.has(item.id))
      .slice(0, 6)
      .map((item) => {
        const display = (zh ? item.nameZh : item.nameEn) ?? item.nameZh
        const container = resolveLaboratorySpecimenContainer({
          referenceCode: item.referenceConcept.code,
          specimen: item.specimen,
          specimenContainer: item.specimenContainer,
        })
        return {
          id: item.id,
          label: display,
          leading: <SpecimenCapDot capColor={container.capColor} className="size-2" />,
          disabled: adoptedItems.length >= 8,
        }
      })
  ), [adoptedItems.length, excludedQuickLabIds, matrixLabItems, zh])

  const safeGroupDrafts = labGroup === undefined ? [] : filterSafeAgentDrafts(labGroup.groupKind, labGroup.agentDrafts)
  const agentAddRows: InlineInvestigationAgentRow[] = safeDrafts
    .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
    .flatMap((draft) => {
      const parsed = parseAgentLabItem(draft)
      if (parsed === undefined) return []
      const info = resolveLabDisplay(parsed.catalogItemId)
      return [{
        draft,
        rowId: parsed.rowId,
        kind: 'laboratory' as const,
        title: info.display,
        subtitle: `${messages.laboratoryIndication}：${indicationLabel(parsed.indicationCode, messages)}`,
        extra: <InvestigationPrice locale={locale} presentation="inline" price={info.outpatientBilling ?? undefined} />,
        issues: extractRowIssues({ rowId: parsed.rowId, draft, previewGroup }),
        onAdopt: (confirmStale: boolean) => {
          if (labGroup !== undefined) {
            controller?.adoptMutation.mutate({
              scope: 'entry',
              groupId: labGroup.groupId,
              draftId: draft.draftId,
              ...(confirmStale ? { confirmStale: true } : {}),
            })
          }
        },
        onDismiss: () => {
          if (labGroup) controller?.dismissDraft(labGroup.groupId, draft.draftId)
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
  const latestTurnId = latestTurnIdInGroup(labGroup)
  const adoptionError = labGroup && controller?.adoptMutation.variables?.groupId === labGroup.groupId
    ? controller.adoptMutation.error?.message
    : undefined

  const adoptedRows: InlineInvestigationAdoptedRow[] = adoptedItems.map((item) => {
    const info = resolveLabDisplay(item.catalogItemId)
    const container = resolveLaboratorySpecimenContainer({
      referenceCode: info.code,
      specimen: info.specimen,
      specimenContainer: info.specimenContainer,
    })
    const allowedCodes = info.allowedIndicationCodes && info.allowedIndicationCodes.length > 0
      ? (info.allowedIndicationCodes.includes(item.indicationCode)
          ? info.allowedIndicationCodes
          : [item.indicationCode, ...info.allowedIndicationCodes])
      : [item.indicationCode]
    const removeDraft = removeDraftByRowId.get(item.rowId)
    return {
      rowId: item.rowId,
      kind: 'laboratory',
      title: info.display,
      code: info.code,
      capColor: container.capColor,
      specimenText: info.specimen?.display ?? (zh ? container.specimenCategoryZh : container.specimenCategoryEn),
      tatOrMethodText: info.tatMinutes === undefined ? undefined : (zh ? `${info.tatMinutes} 分钟` : `${info.tatMinutes} min`),
      priceNode: info.outpatientBilling ? (
        <InvestigationPrice locale={locale} presentation="inline" price={info.outpatientBilling} />
      ) : undefined,
      indicationNode: readOnly ? (
        <span className="text-xs text-muted-foreground">{indicationLabel(item.indicationCode, messages)}</span>
      ) : (
        <InlineCellPillPopover
          ariaLabel={`${info.display} ${messages.laboratoryIndication}`}
          contentClassName="w-56 p-1.5"
          disabled={mutationPending}
          label={indicationLabel(item.indicationCode, messages)}
          title={messages.laboratoryIndication}
          tone="neutral"
        >
          {close => (
            <div className="flex flex-col gap-0.5">
              {allowedCodes.map(code => (
                <Button
                  key={code}
                  agentResponsibility
                  className="h-auto justify-between px-2 py-1.5 text-left text-xs font-normal"
                  onClick={() => {
                    close()
                    if (code !== item.indicationCode) {
                      void upsertLaboratoryItem(item.catalogItemId, code, info)
                    }
                  }}
                  size="xs"
                  type="button"
                  variant={code === item.indicationCode ? 'secondary' : 'ghost'}
                >
                  <span>{indicationLabel(code, messages)}</span>
                  {code === item.indicationCode ? <CheckIcon aria-hidden="true" className="size-3 text-info" /> : null}
                </Button>
              ))}
            </div>
          )}
        </InlineCellPillPopover>
      ),
      extra: (
        <>
          <ListRowFieldDrafts group={labGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={previewGroup} />
          <PendingIndicationLine
            catalogItemId={item.catalogItemId}
            revision={recommendationRevision}
            scope={recommendationScope}
            target={{ caseId, kind: 'outpatient' }}
          />
        </>
      ),
      previewGroup,
      removeDraft,
      onRemove: () => { void removeLabRow(item.rowId) },
      onAdoptRemove: removeDraft === undefined ? undefined : (confirmStale: boolean) => {
        if (labGroup !== undefined) {
          controller?.adoptMutation.mutate({
            scope: 'entry',
            groupId: labGroup.groupId,
            draftId: removeDraft.draftId,
            ...(confirmStale ? { confirmStale: true } : {}),
          })
        }
      },
      onDismissRemove: removeDraft === undefined ? undefined : () => {
        if (labGroup) controller?.dismissDraft(labGroup.groupId, removeDraft.draftId)
      },
    }
  })

  const footerEntries: SpecimenFooterEntry[] = adoptedItems.map((item) => {
    const info = resolveLabDisplay(item.catalogItemId)
    return {
      id: item.rowId,
      kind: 'laboratory',
      referenceCode: info.code,
      specimen: info.specimen,
      specimenContainer: info.specimenContainer,
      priceFen: info.outpatientBilling?.priceFen,
    }
  })

  const totalResults = referenceSearch.data?.total ?? 0
  const pageSize = referenceSearch.data?.pageSize ?? 20
  const totalPages = Math.max(1, Math.ceil(totalResults / pageSize))
  const searchFooterHint = totalPages > 1 ? (
    <div className="flex items-center justify-between gap-2">
      <span>{zh ? `共 ${totalResults} 条 · 第 ${searchPage}/${totalPages} 页` : `${totalResults} total · Page ${searchPage}/${totalPages}`}</span>
      <div className="flex items-center gap-1">
        <Button
          disabled={searchPage <= 1 || referenceSearch.isFetching}
          onClick={() => {
            const next = Math.max(1, searchPage - 1)
            setSearchPage(next)
            referenceSearch.onSearch(lastSearchedQuery ?? searchInput.trim(), next)
          }}
          onMouseDown={event => event.preventDefault()}
          size="xs"
          type="button"
          variant="outline"
        >
          {zh ? '上一页' : 'Previous'}
        </Button>
        <Button
          disabled={searchPage >= totalPages || referenceSearch.isFetching}
          onClick={() => {
            const next = Math.min(totalPages, searchPage + 1)
            setSearchPage(next)
            referenceSearch.onSearch(lastSearchedQuery ?? searchInput.trim(), next)
          }}
          onMouseDown={event => event.preventDefault()}
          size="xs"
          type="button"
          variant="outline"
        >
          {zh ? '下一页' : 'Next'}
        </Button>
      </div>
    </div>
  ) : undefined

  const addRowControl = (
    <InlineCatalogAddRow
      agentResponsibility
      catalogType="laboratory"
      disabled={mutationPending}
      emptyText={zh ? '没有匹配的检验项目' : 'No matching laboratory items'}
      errorMessage={referenceSearch.isError ? (zh ? '无法加载本院检验目录' : 'Unable to load the hospital laboratory catalog') : null}
      footerHint={searchFooterHint}
      headerHint={zh ? '检验目录（拼音 / 名称 / LOINC）' : 'Laboratory catalog (name / LOINC)'}
      inputAriaLabel={zh ? '搜索并添加检验项目' : 'Search and add laboratory item'}
      items={autocompleteOptions}
      loading={referenceSearch.isFetching}
      onOpenChange={setSearchOpen}
      onRetry={() => referenceSearch.onSearch(lastSearchedQuery ?? searchInput.trim(), searchPage)}
      onSelect={async (item) => {
        if (item.outpatientBilling === undefined) return false
        const indication = item.allowedIndicationCodes[0] ?? 'clinical-evaluation'
        return upsertLaboratoryItem(item.id, indication, {
          allowedIndicationCodes: item.allowedIndicationCodes,
          code: item.referenceConcept.code,
          display: (zh ? item.nameZh : item.nameEn) ?? item.nameZh,
          outpatientBilling: item.outpatientBilling,
          specimen: item.specimen,
          specimenContainer: item.specimenContainer,
          tatMinutes: item.tatMinutes,
        })
      }}
      onValueChange={setSearchInput}
      placeholder={zh ? '输入检验名称、拼音首字母或 LOINC，回车直加（按 / 快速聚焦）…' : 'Search test name or LOINC, Enter to add (press / to focus)…'}
      retryLabel={zh ? '重试' : 'Retry'}
      value={searchInput}
    />
  )

  const entry = readOnly ? null : (
    <div className="flex min-w-0 flex-col gap-2.5" data-changeset-section="laboratory">
      <OrderSetSelectorBar
        collapsible
        disabled={readOnly || mutationPending}
        itemKinds={['laboratory', 'examination']}
        locale={locale}
        onApply={handleApplyOrderSet}
        target={{ caseId, scope: 'outpatient' }}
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

  const pending = (
    <section
      aria-label={zh ? '待签批检验项目' : 'Pending laboratory orders'}
      className="flex min-w-0 flex-col gap-2.5"
      data-changeset-investigation="laboratory"
    >
      <InlineInvestigationTable
        addRowControl={addRowControl}
        adoptedRows={adoptedRows}
        agentAddRows={visibleAgentAddRows}
        capCountText={zh ? `待签 ${adoptedItems.length} / 8` : `${adoptedItems.length} / 8 pending`}
        emptyText={zh ? '暂无待签批检验项目' : 'No pending laboratory orders'}
        errorMessage={editError ?? adoptionError ?? null}
        expiredRemovals={expiredRemovals}
        footerEntries={footerEntries}
        incompleteDrafts={incompleteDrafts}
        locale={locale}
        matrixOpen={matrixOpen}
        matrixToggleAvailable={matrixGroups.length > 0}
        notice={notice}
        onAdoptAll={() => {
          if (labGroup && eligibleDrafts.length > 0) {
            controller?.adoptMutation.mutate({
              scope: 'section',
              groupId: labGroup.groupId,
              draftIds: eligibleDrafts.map(draft => draft.draftId),
            })
          }
        }}
        onDiscardAll={() => { void discardAllLab() }}
        onDismissExpiredRemoval={draft => { if (labGroup) controller?.dismissDraft(labGroup.groupId, draft.draftId) }}
        onDismissIncomplete={draft => { if (labGroup) controller?.dismissDraft(labGroup.groupId, draft.draftId) }}
        onQuickPick={(id) => {
          const svc = matrixLabItems.find(item => item.id === id) ?? referenceItems.find(item => item.id === id)
          if (svc && svc.outpatientBilling !== undefined) {
            void upsertLaboratoryItem(svc.id, svc.allowedIndicationCodes[0] ?? 'clinical-evaluation', {
              allowedIndicationCodes: svc.allowedIndicationCodes,
              code: svc.referenceConcept.code,
              display: (zh ? svc.nameZh : svc.nameEn) ?? svc.nameZh,
              outpatientBilling: svc.outpatientBilling,
              specimen: svc.specimen,
              specimenContainer: svc.specimenContainer,
              tatMinutes: svc.tatMinutes,
            })
          }
        }}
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
      <OutpatientPackSuggestionsSection
        adoptedCatalogItemIds={new Set(adoptedItems.map(item => item.catalogItemId))}
        caseId={caseId}
        disabled={readOnly || mutationPending}
        enabled={active && !propReadOnly}
        kind="laboratory"
        locale={locale}
        pack={packSupport}
        onAdoptOrderableRow={(draft) => {
          if (draft.kind !== 'laboratory' || controller === undefined || readOnly) return
          if (draft.reviewedService !== undefined) {
            displayCacheRef.current.set(draft.catalogItemId, {
              display: resolveLabDisplay(draft.catalogItemId).display,
              ...(draft.reviewedService.outpatientBilling === undefined || draft.reviewedService.outpatientBilling === null
                ? {}
                : { outpatientBilling: draft.reviewedService.outpatientBilling }),
            })
          }
          setEditError(null)
          void controller.enqueueEdit([labDraftEdit([draft])]).catch((error) => {
            setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
          })
        }}
        revision={recommendationRevision}
        scope={recommendationScope}
      />
    </section>
  )
  return (
    <>
      {propReadOnly || activeRequest === undefined || activeRequest.status === 'cancelled' ? null : <DoctorRecordReviewNotice caseId={caseId}
        authoredAt={activeRequest.authoredAt} locale={locale} onReview={() => {
          selectRequest(activeRequest.id)
          requestAnimationFrame(() => { recordRef.current?.scrollIntoView({ block: 'nearest' }); recordRef.current?.focus() })
        }} />}
      <InvestigationRequestWorkspace
        entry={entry} pending={pending}
        locale={locale} selectedRequestId={activeRequest?.id} onSelectRequest={selectRequest}
        requests={requests.map(request => ({ id: request.id, title: requestName(request),
          ...investigationProgress(request, actionContext, locale),
          inProgress: ['issued', 'accepted', 'in-progress'].includes(request.status) }))}>
        {activeRequest === undefined ? null : (
          <section className="flex min-w-0 flex-col gap-3" aria-label={requestName(activeRequest)} ref={recordRef} tabIndex={-1}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{requestName(activeRequest)}</h3>
              <Badge variant="outline">{investigationProgress(activeRequest, actionContext, locale).statusLabel}</Badge>
            </div>
            <p className="text-xs text-muted-foreground">{messages.laboratoryIndication}: {indicationLabel(activeRequest.indicationCode, messages)}</p>
            <InvestigationBilling billing={activeRequest.billing} locale={locale} />
            {activeRequest.generationError === undefined ? null : (
              <Alert variant="destructive"><CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{outpatientInvestigationErrorMessage(activeRequest.generationError.code, locale)}</AlertTitle></Alert>
            )}
            {activeRequest.status === 'in-progress' ? (
              <Alert><RefreshCwIcon aria-hidden="true" className="animate-spin" /><AlertTitle>{messages.laboratoryResultPending}</AlertTitle></Alert>
            ) : null}
            {actionContext?.onRead && activeRequest.report && <Button size="sm" variant="outline"
              onClick={() => actionContext.onRead?.(activeRequest.report!.diagnosticReportId)}>{locale === 'zh-CN' ? '阅读' : 'Read'}</Button>}
            {activeRequest.report === undefined ? null : (
              <LaboratoryRequestReport correctionAction={actions.correct}
                itemName={requestName(activeRequest)} key={`report:${activeRequest.id}:${activeRequest.report.diagnosticReportId}`}
                locale={locale} messages={messages} readOnly={propReadOnly} request={activeRequest} selectedReportId={selectedReportId} showCorrection={showCorrection} />
            )}
          </section>
        )}
      </InvestigationRequestWorkspace>
    </>
  )
}


export function LaboratoryRequestReport({ correctionAction, itemName, locale, messages, readOnly: _readOnly, request, selectedReportId, showCorrection }: {
  correctionAction: LaboratoryPageActions['correct']
  itemName: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  readOnly: boolean
  request: LaboratoryRequest
  selectedReportId?: string | undefined
  showCorrection: boolean
}): React.JSX.Element {
  const report = request.report
  if (report === undefined) throw new Error('The laboratory report is required')
  const headingId = `laboratory-request-report-${request.id}`
  const correctionSupported = report.results.every(isQuantitativeLaboratoryResult)
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h5 className="text-sm font-semibold" id={headingId}>
          {itemName} · {messages.laboratoryReport}
        </h5>
      </div>
      <LaboratoryReportVersion
        current
        locale={locale}
        messages={messages}
        report={report}
      />
      {correctionAction.allowed && showCorrection && correctionSupported ? (
        <LaboratoryReportCorrectionForm
          action={correctionAction}
          itemName={itemName}
          messages={messages}
          report={report}
          request={request}
        />
      ) : null}
      {request.previousReports.length === 0 ? null : (
        <details open={request.previousReports.some(previous => previous.diagnosticReportId === selectedReportId)}>
          <summary className="cursor-pointer text-xs font-semibold text-muted-foreground">
            {messages.laboratoryReportHistory}
          </summary>
          <div className="mt-3 flex flex-col gap-3">
          {request.previousReports.toReversed().map(previousReport => (
            <LaboratoryReportVersion
              current={false}
              key={previousReport.diagnosticReportId}
              locale={locale}
              messages={messages}
              report={previousReport}
            />
          ))}
          </div>
        </details>
      )}
    </section>
  )
}

function LaboratoryReportCorrectionForm({ action, itemName, messages, report, request }: {
  action: LaboratoryPageActions['correct']
  itemName: string
  messages: ReturnType<typeof getWorkspaceMessages>
  report: LaboratoryReport
  request: LaboratoryRequest
}): React.JSX.Element {
  const [preview, setPreview] = useState<LaboratoryReportCorrectionInput>()
  const pendingThisRequest = action.pending && action.pendingRequestId === request.id
  const quantitativeResults = report.results.filter(isQuantitativeLaboratoryResult)
  const submitPreview = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setPreview({
      conclusion: String(form.get('conclusion') ?? ''),
      reason: String(form.get('reason') ?? ''),
      results: quantitativeResults.map(result => ({
        code: result.code,
        value: Number(form.get(`result:${result.code}`)),
      })),
    })
  }
  return (
    <section className="flex flex-col gap-3 border-t pt-4">
      {action.successRequestId === request.id ? (
        <Alert>
          <CheckIcon aria-hidden="true" />
          <AlertTitle>{messages.laboratoryReportCorrectionSaved}</AlertTitle>
        </Alert>
      ) : null}
      <form
        aria-label={`${messages.openLaboratoryReportCorrection} ${itemName}`}
        onSubmit={submitPreview}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`laboratory-report-correction-conclusion-${request.id}`}>
              {messages.laboratoryReportCorrectionConclusion}
            </FieldLabel>
            <Textarea
              defaultValue={report.conclusion.trim()}
              id={`laboratory-report-correction-conclusion-${request.id}`}
              maxLength={2_000}
              minLength={2}
              name="conclusion"
              required
            />
          </Field>
          <FieldSet>
            <FieldLegend variant="label">{messages.result}</FieldLegend>
            <FieldGroup className="grid gap-3 @min-[640px]/case-content:grid-cols-2">
              {quantitativeResults.map(result => (
                <Field key={result.code}>
                  <FieldLabel htmlFor={`laboratory-report-correction-${request.id}-${result.code}`}>
                    {result.display} · {messages.result}
                  </FieldLabel>
                  <Input
                    defaultValue={result.value}
                    id={`laboratory-report-correction-${request.id}-${result.code}`}
                    name={`result:${result.code}`}
                    required
                    step="any"
                    type="number"
                  />
                </Field>
              ))}
            </FieldGroup>
          </FieldSet>
          <Field>
            <FieldLabel htmlFor={`laboratory-report-correction-reason-${request.id}`}>
              {messages.laboratoryReportCorrectionReason}
            </FieldLabel>
            <Textarea
              id={`laboratory-report-correction-reason-${request.id}`}
              maxLength={500}
              minLength={2}
              name="reason"
              required
            />
          </Field>
          <div className="flex justify-end">
            <Button disabled={action.pending} type="submit" variant="outline">
              {pendingThisRequest
                ? <RefreshCwIcon aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                : <FlaskConicalIcon data-icon="inline-start" />}
              {messages.previewLaboratoryReportCorrection}
            </Button>
          </div>
        </FieldGroup>
      </form>
      {action.error !== null && action.lastRequestId === request.id ? (
        <ErrorAlert
          message={getWorkspaceErrorMessage(action.error, messages)}
          title={getWorkspaceErrorTitle(action.error, messages, messages.operationFailed)}
        />
      ) : null}
      <AlertDialog
        pending={action.pending}
        onOpenChange={open => {
          if (!open) setPreview(undefined)
        }}
        open={preview !== undefined}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{messages.confirmLaboratoryReportCorrection}</AlertDialogTitle>
            <AlertDialogDescription>
              {messages.laboratoryReportCorrectionConfirmationDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {preview === undefined ? null : (
            <div className="max-h-[50vh] space-y-3 overflow-y-auto text-sm">
              <dl className="space-y-3">
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {messages.laboratoryReportCorrectionConclusion}
                  </dt>
                  <dd className="mt-1 whitespace-pre-wrap break-words">{preview.conclusion}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{messages.result}</dt>
                  <dd className="mt-1">
                    <ul className="space-y-1.5">
                      {preview.results.map((result, index) => (
                        <li className="flex flex-wrap justify-between gap-x-3 gap-y-1" key={result.code}>
                          <span>{quantitativeResults[index]?.display ?? result.code}</span>
                          <span className="font-medium">
                            {result.value} {quantitativeResults[index]?.unit.display ?? ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {messages.laboratoryReportCorrectionReason}
                  </dt>
                  <dd className="mt-1 whitespace-pre-wrap break-words">{preview.reason}</dd>
                </div>
              </dl>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
            <AlertDialogAction
              data-agent-confirm={messages.confirmLaboratoryReportCorrection}
              disabled={action.pending}
              onClick={() => {
                if (preview === undefined) return
                action.onSubmit(request, preview)
                setPreview(undefined)
              }}
            >
              {messages.confirmLaboratoryReportCorrection}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

export function LaboratoryReportVersion({ current, locale, messages, report, showHeader = true }: {
  showHeader?: boolean
  current: boolean
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  report: LaboratoryReport
}): React.JSX.Element {
  const [resultFilter, setResultFilter] = useState('all')
  const abnormalResults = report.results.filter(
    result => result.interpretation !== 'normal' || ('critical' in result && result.critical === true),
  )
  const results = current && resultFilter === 'abnormal' ? abnormalResults : report.results
  const versionLabel = (
    current
      ? messages.laboratoryReportCurrentVersion
      : messages.laboratoryReportReplacedVersion
  ).replace('{version}', report.revisionNumber.toLocaleString(locale))
  return (
    <div className="flex flex-col gap-3 border-t pt-3">
      {showHeader && <>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={current ? 'secondary' : 'outline'}>{versionLabel}</Badge>
          {report.acknowledgement === undefined ? null : (
            <Badge variant="success">{messages.laboratoryReportAcknowledged}</Badge>
          )}
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          {locale === 'zh-CN' ? '签发：' : 'Issued: '}{formatClinicalDateTime(report.issuedAt, locale)}
          {report.acknowledgement === undefined ? '' : `${locale === 'zh-CN' ? ' · 已复核 ' : ' · Acknowledged: '}${formatClinicalDateTime(report.acknowledgement.acknowledgedAt, locale)}`}
        </p>
      </>}
      {report.revisionReason === undefined ? null : (
        <p className="text-xs text-muted-foreground">
          <span className="font-medium">{messages.laboratoryReportRevisionReason}: </span>
          {report.revisionReason}
        </p>
      )}
      <p className="text-sm">
        <span className="font-medium">{messages.laboratoryReportConclusion}: </span>
        {report.conclusion.trim()}
      </p>
      {current ? (
        <ToggleGroup data-view-switch="" aria-label={locale === 'zh-CN' ? '检验指标显示范围' : 'Laboratory indicator filter'}
          value={[resultFilter]} onValueChange={values => { if (values[0] !== undefined) setResultFilter(values[0]) }} size="sm" variant="outline">
          <ToggleGroupItem value="all">{locale === 'zh-CN' ? '全部指标' : 'All indicators'}</ToggleGroupItem>
          <ToggleGroupItem value="abnormal">{locale === 'zh-CN' ? `仅异常 ${abnormalResults.length}` : `Abnormal only ${abnormalResults.length}`}</ToggleGroupItem>
        </ToggleGroup>
      ) : null}
      {results.length === 0 ? <p className="text-sm text-muted-foreground">{locale === 'zh-CN' ? '本报告没有异常指标' : 'This report has no abnormal indicators'}</p> : <Table className="min-w-[560px]">
        <TableHeader>
          <TableRow>
            <TableHead>{messages.laboratoryItem}</TableHead>
            <TableHead>{messages.result}</TableHead>
            <TableHead>{locale === 'zh-CN' ? '单位' : 'Unit'}</TableHead>
            <TableHead>{messages.referenceRange}</TableHead>
            <TableHead>{locale === 'zh-CN' ? '提示' : 'Interpretation'}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {results.map((result) => {
            const unit = 'unit' in result ? result.unit.display : undefined
            const critical = 'critical' in result && result.critical === true
            return (
              <TableRow key={result.observationId}>
                <TableCell className="break-words whitespace-normal font-medium">
                  {laboratoryResultName(result.code, messages, result.display)}
                </TableCell>
                <TableCell className={`whitespace-nowrap tabular-nums ${critical ? 'font-semibold text-destructive' : ''}`}>{laboratoryResultValue(result.value, undefined, locale, messages)}</TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">{unit ?? '—'}</TableCell>
                <TableCell className="break-words whitespace-normal">{result.referenceRange.text}</TableCell>
                <TableCell>{result.interpretation === 'normal' && !critical ? <span className="text-xs text-muted-foreground">{messages.normal}</span>
                  : <span className="inline-flex flex-wrap items-center gap-1">
                      {result.interpretation !== 'normal' ? <Badge variant="warning">{interpretationLabel(result.interpretation, messages)}</Badge> : null}
                      {critical ? <Badge variant="destructive">{locale === 'zh-CN' ? '危急值' : 'Critical'}</Badge> : null}
                    </span>}</TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>}
    </div>
  )
}


function LaboratoryReportView({ locale, messages, report }: {
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  report: NonNullable<DoctorCaseDetail['report']>
}): React.JSX.Element {
  return (
    <section aria-labelledby="laboratory-report-heading" className="flex flex-col gap-3 border-b pb-5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold" id="laboratory-report-heading">{messages.laboratoryReport}</h3>
        <Badge variant="secondary">{report.status}</Badge>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{messages.laboratoryItem}</TableHead>
            <TableHead>{messages.result}</TableHead>
            <TableHead>{messages.referenceRange}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.results.map(result => (
            <TableRow key={result.code}>
              <TableCell className="font-medium">{laboratoryResultName(result.code, messages)}</TableCell>
              <TableCell>
                <span>{laboratoryResultValue(result.value, result.unit, locale, messages)}</span>
                {result.interpretation === undefined ? null : (
                  <Badge className="ml-2" variant="outline">{interpretationLabel(result.interpretation, messages)}</Badge>
                )}
              </TableCell>
              <TableCell>{result.referenceRange ?? '—'}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  )
}


function laboratoryResultName(
  code: string,
  messages: ReturnType<typeof getWorkspaceMessages>,
  fallback = code,
): string {
  if (code === '80382-5') return messages.resultCode_803825
  if (code === '6690-2') return messages.resultCode_66902
  if (code === '718-7') return messages.resultCode_7187
  if (code === '777-3') return messages.resultCode_7773
  if (code === '1988-5') return messages.resultCode_19885
  return fallback
}


function laboratoryResultValue(
  value: boolean | number | string | { code: string; display: string; system: string },
  unit: string | undefined,
  locale: WorkspaceLocale,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (typeof value === 'boolean') return value ? messages.positive : messages.negative
  if (typeof value === 'object') return value.display
  const formatted = typeof value === 'number' ? new Intl.NumberFormat(locale).format(value) : value
  return unit === undefined ? formatted : `${formatted} ${unit}`
}

function isQuantitativeLaboratoryResult(
  result: LaboratoryReport['results'][number],
): result is Extract<LaboratoryReport['results'][number], { value: number }> {
  return typeof result.value === 'number' && 'unit' in result
}

function interpretationLabel(code: string, messages: ReturnType<typeof getWorkspaceMessages>): string {
  if (code === 'H' || code === 'high') return messages.abnormalHigh
  if (code === 'L' || code === 'low') return messages.abnormalLow
  if (code === 'N' || code === 'normal') return messages.normal
  if (code === 'POS') return messages.positive
  return messages.abnormal
}
