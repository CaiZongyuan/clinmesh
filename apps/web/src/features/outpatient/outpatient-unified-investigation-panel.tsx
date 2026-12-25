import { resolveLaboratorySpecimenContainer } from '@clinmesh/core/laboratory-specimen-container'
import {
  laboratoryBatchItemSchema,
  pathologyBatchItemSchema,
  serviceIndicationBatchItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetGroupView,
  type EditGroupInput,
  type LaboratoryBatchItem,
  type PathologyBatchItem,
  type ServiceIndicationBatchItem,
} from '@clinmesh/contracts/clinical-proposal'
import type {
  CaseLaboratoryCatalogSearch,
  ClinicalCatalog,
  DoctorCaseDetail,
  ExaminationRequest,
  ExaminationServiceSnapshot,
  ImagingRequest,
  ImagingServiceSnapshot,
  LaboratoryRequest,
  LaboratorySpecimenContainer,
  PathologyRequest,
} from '@clinmesh/contracts/his'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { CheckIcon, CircleAlertIcon, MicroscopeIcon, PlusIcon, RefreshCwIcon } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import type { getWorkspaceMessages, WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InvestigationBilling, InvestigationPrice } from '../billing-drg/index.ts'
import { PendingIndicationLine } from '../cds/index.ts'
import {
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  filterSafeAgentDrafts,
  findOpenDraftGroup,
  latestTurnIdInGroup,
  ListRowFieldDrafts,
  resolveListRowDisplayDrafts,
} from '../clinical-proposal/index.ts'
import {
  ExaminationReportText,
  indicationLabel,
  investigationProgress,
  outpatientInvestigationErrorMessage,
  type OutpatientInvestigationActionContext,
} from '../diagnostics/index.ts'
import {
  OrderSetFeedbackBanner,
  OrderSetQuickChips,
  useOrderSetApplier,
} from '../pharmacy/index.ts'
import type { ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'
import type { InvestigationCategory } from './doctor-case-support.tsx'
import { DoctorDraftEditorScope, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import type { ImagingPageActions } from './imaging-page.tsx'
import {
  InlineCatalogAddRow,
  InlineCellPillPopover,
  type InlineCatalogOption,
  type InlineQuickChipItem,
} from './inline-order-grid.tsx'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'
import { investigationCategoryLabel } from './investigation-category-filter.tsx'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import { labDraftEdit, parseAdoptedLabItems } from './laboratory-draft.ts'
import type { LaboratoryPageActions } from './laboratory-page.tsx'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import {
  DEFAULT_INLINE_INDICATION_EN,
  DEFAULT_INLINE_INDICATION_ZH,
  InlineIndicationTextCell,
  InlineInvestigationTable,
  SpecimenCapDot,
  formatInlinePriceFen,
  type InlineInvestigationAdoptedRow,
  type InlineInvestigationAgentRow,
  type SpecimenFooterEntry,
} from './outpatient-inline-investigation-grid.tsx'
import { OutpatientInvestigationDraftList } from './outpatient-investigation-draft-list.tsx'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import { investigationOrderSetEdits } from './outpatient-order-set-edits.ts'
import {
  useExaminationServices,
  useImagingServices,
  useLaboratoryReferences,
  usePathologyServices,
} from './outpatient-reference-queries.ts'
import { OutpatientPackSuggestionsSection } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import { collectExcludedQuickLabIds } from './pack-suggestion-model.ts'
import type { PathologyPageActions } from './pathology-page.tsx'

const LazyLaboratoryRequestReport = lazy(() => import('./laboratory-page.tsx').then(mod => ({ default: mod.LaboratoryRequestReport })))
const LazyImagingRequestList = lazy(() => import('./imaging-page.tsx').then(mod => ({ default: mod.ImagingRequestList })))
const LazyPathologyComposerDialog = lazy(() => import('./pathology-page.tsx').then(mod => ({ default: mod.PathologyComposerDialog })))
const LazyPathologyRequestList = lazy(() => import('./pathology-page.tsx').then(mod => ({ default: mod.PathologyRequestList })))

function formatPathologyProcedureLabel(procedure: { readonly code: string; readonly display?: string | undefined; readonly performedAt: string }): string {
  return `${procedure.display ?? procedure.code} · ${procedure.performedAt.slice(0, 10)}`
}

type WorkspaceMessages = ReturnType<typeof getWorkspaceMessages>
type LabRefItem = CaseLaboratoryCatalogSearch['items'][number]

interface CachedLabDisplay {
  readonly allowedIndicationCodes?: readonly string[] | undefined
  readonly code?: string | undefined
  readonly display: string
  readonly outpatientBilling?: ClinicalCatalog['laboratory'][number]['outpatientBilling'] | undefined
  readonly specimen?: { readonly code?: string | undefined; readonly display?: string | undefined } | undefined
  readonly specimenContainer?: LaboratorySpecimenContainer | null | undefined
  readonly tatMinutes?: number | undefined
}

type UnifiedSearchCandidate =
  | { readonly kind: 'laboratory'; readonly item: LabRefItem }
  | { readonly kind: 'examination'; readonly available: boolean; readonly service: ExaminationServiceSnapshot }
  | { readonly kind: 'imaging'; readonly available: boolean; readonly service: ImagingServiceSnapshot }

type UnifiedIssuedEntry =
  | { readonly key: string; readonly kind: 'laboratory'; readonly request: LaboratoryRequest; readonly title: string }
  | { readonly key: string; readonly kind: 'examination'; readonly request: ExaminationRequest; readonly title: string }
  | { readonly key: string; readonly kind: 'imaging'; readonly request: ImagingRequest; readonly title: string }
  | { readonly key: string; readonly kind: 'pathology'; readonly request: PathologyRequest; readonly title: string }

function parseAdoptedPathologyItems(rawItems: unknown): PathologyBatchItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: PathologyBatchItem[] = []
  for (const raw of rawItems) {
    const parsed = pathologyBatchItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items
}

function parseAgentPathologyItem(draft: ChangesetAgentDraftEntry): PathologyBatchItem | undefined {
  if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return undefined
  const rec = draft.value as Record<string, unknown>
  const rowId = typeof rec.rowId === 'string' && rec.rowId.trim().length > 0
    ? rec.rowId.trim()
    : draft.rowId ?? buildSafeChangesetRowId('path-agent', draft.draftId)
  const parsed = pathologyBatchItemSchema.safeParse({ ...rec, rowId })
  return parsed.success ? parsed.data : undefined
}

function parseAdoptedServiceItems(rawItems: unknown): ServiceIndicationBatchItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: ServiceIndicationBatchItem[] = []
  for (const raw of rawItems) {
    const parsed = serviceIndicationBatchItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items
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

function parseAgentServiceItem(
  draft: ChangesetAgentDraftEntry,
  prefix: 'exam-agent' | 'img-agent',
): ServiceIndicationBatchItem | undefined {
  if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return undefined
  const rec = draft.value as Record<string, unknown>
  const rowId = typeof rec.rowId === 'string' && rec.rowId.trim().length > 0
    ? rec.rowId.trim()
    : draft.rowId ?? buildSafeChangesetRowId(prefix, draft.draftId)
  const parsed = serviceIndicationBatchItemSchema.safeParse({ ...rec, rowId })
  return parsed.success ? parsed.data : undefined
}

/**
 * 门诊「检验」页签统一跨类 A+ 工作区（检验 + 功能检查 + 放射检查 + 病理会诊弹窗）：
 * - 首屏直接呈现跨类统一可变表格 + 表尾常驻高频补加胶囊 + 末行三类直搜（自动按类别路由草稿组，各组独立 8 项上限）；
 * - 表尾复用 `@clinmesh/core/laboratory-specimen-container` 汇总采血管管帽、科室数与预估总价；
 * - 病理会诊从表头工具栏按钮直达独立弹窗（`PathologyComposerDialog`），存在待签或建议病理项时挂在表格下方轻量区块；
 * - 下方已开具申请列表支持按类别筛选（检验／功能检查／放射检查／病理会诊），报告阅读继续走 `OutpatientReportReader`。
 */
export function OutpatientUnifiedInvestigationPanel({
  active,
  actionContext,
  detail,
  elementId,
  imagingActions,
  laboratoryActions,
  laboratoryCatalog,
  locale,
  messages,
  onSelectRequest,
  orderGate,
  pathologyActions,
  pathologyDisabled,
  preloadedLabItems,
  readOnly: propReadOnly,
  recommendationRevision,
  recommendationScope,
  referenceSearch,
  selectedCategory,
  selectedReportId,
  selectedRequestId,
  showCorrection,
}: {
  readonly active: boolean
  readonly actionContext?: OutpatientInvestigationActionContext | undefined
  readonly detail: DoctorCaseDetail
  readonly elementId?: string | undefined
  readonly imagingActions: ImagingPageActions
  readonly laboratoryActions: LaboratoryPageActions
  readonly laboratoryCatalog: ClinicalCatalog['laboratory']
  readonly locale: WorkspaceLocale
  readonly messages: WorkspaceMessages
  readonly onSelectRequest?: ((category: InvestigationCategory, requestId: string) => void) | undefined
  readonly orderGate?: OutpatientOrderPrerequisiteGate | undefined
  readonly pathologyActions?: PathologyPageActions | undefined
  readonly pathologyDisabled: boolean
  readonly preloadedLabItems?: readonly LabRefItem[] | undefined
  readonly readOnly: boolean
  readonly recommendationRevision?: string | undefined
  readonly recommendationScope?: string | undefined
  readonly referenceSearch: ReferenceCatalogSearches['laboratory']
  readonly selectedCategory?: InvestigationCategory | undefined
  readonly selectedReportId?: string | undefined
  readonly selectedRequestId?: string | undefined
  readonly showCorrection: boolean
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const dismissDraftItem = useDoctorDraftItemEdit()
  const changesetContext = useOutpatientChangeset()
  const controller = changesetContext?.controller
  const previewResult = changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)
  const readOnly = propReadOnly || !clinicalProposalEnabled || controller === undefined

  const labGroup = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'laboratory')
  const examGroup = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'examination')
  const imagingGroup = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'imaging')
  const pathologyGroup = pathologyDisabled ? undefined : findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'pathology')

  const findPreviewGroup = (group: ClinicalChangesetGroupView | undefined) =>
    group === undefined || previewResult === null
      ? undefined
      : previewResult.groups.find(entry => entry.groupId === group.groupId)

  const labPreviewGroup = findPreviewGroup(labGroup)
  const examPreviewGroup = findPreviewGroup(examGroup)
  const imagingPreviewGroup = findPreviewGroup(imagingGroup)
  const pathologyPreviewGroup = findPreviewGroup(pathologyGroup)

  const adoptedLab = useMemo(() => parseAdoptedLabItems(labGroup?.payload.items), [labGroup?.payload.items])
  const adoptedExam = useMemo(() => parseAdoptedServiceItems(examGroup?.payload.items), [examGroup?.payload.items])
  const adoptedImaging = useMemo(() => parseAdoptedServiceItems(imagingGroup?.payload.items), [imagingGroup?.payload.items])
  const adoptedPathology = useMemo(() => parseAdoptedPathologyItems(pathologyGroup?.payload.items), [pathologyGroup?.payload.items])

  const labSafeDrafts = useMemo(() => resolveListRowDisplayDrafts(labGroup), [labGroup])
  const examSafeDrafts = useMemo(() => resolveListRowDisplayDrafts(examGroup), [examGroup])
  const imagingSafeDrafts = useMemo(() => resolveListRowDisplayDrafts(imagingGroup), [imagingGroup])
  const pathologySafeDrafts = useMemo(() => resolveListRowDisplayDrafts(pathologyGroup), [pathologyGroup])

  const labUnadoptedCount = countSafeUnadoptedDraftsInGroup(labGroup)
  const examUnadoptedCount = countSafeUnadoptedDraftsInGroup(examGroup)
  const imagingUnadoptedCount = countSafeUnadoptedDraftsInGroup(imagingGroup)
  const pathologyUnadoptedCount = countSafeUnadoptedDraftsInGroup(pathologyGroup)

  const [searchInput, setSearchInput] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [lastSearchedQuery, setLastSearchedQuery] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const [pathologyComposerOpen, setPathologyComposerOpen] = useState(false)
  const [pathologyNotice, setPathologyNotice] = useState('')
  const [pathologyEditError, setPathologyEditError] = useState<string | null>(null)

  const externalIssuedKey = selectedCategory !== undefined && selectedRequestId !== undefined
    ? `${selectedCategory}:${selectedRequestId}`
    : undefined
  const [selectedIssuedKey, setSelectedIssuedKey] = useState<string | undefined>(externalIssuedKey)
  useEffect(() => {
    if (externalIssuedKey !== undefined) {
      setSelectedIssuedKey(externalIssuedKey)
    }
  }, [externalIssuedKey])

  const catalogById = useMemo(() => new Map(laboratoryCatalog.map(item => [item.id, item])), [laboratoryCatalog])
  const displayCacheRef = useRef<Map<string, CachedLabDisplay>>(new Map())

  const searchOnSearchRef = useRef(referenceSearch.onSearch)
  searchOnSearchRef.current = referenceSearch.onSearch
  const initializedRef = useRef(false)

  useEffect(() => {
    if (!active || readOnly || initializedRef.current) return
    initializedRef.current = true
    if (referenceSearch.data === undefined && !referenceSearch.isFetching && !referenceSearch.isError) {
      setLastSearchedQuery('')
      searchOnSearchRef.current('', 1)
    }
  }, [active, readOnly, referenceSearch.data, referenceSearch.isError, referenceSearch.isFetching])

  useEffect(() => {
    if (!searchOpen || readOnly) return
    const trimmed = searchInput.trim()
    if (trimmed.length === 1) return
    if (lastSearchedQuery === trimmed) return
    const delay = lastSearchedQuery === null ? 0 : 250
    const timer = window.setTimeout(() => {
      setLastSearchedQuery(trimmed)
      searchOnSearchRef.current(trimmed, 1)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [lastSearchedQuery, readOnly, searchInput, searchOpen])

  const examServicesQuery = useExaminationServices(detail.caseId, active && !readOnly)
  const imagingServicesQuery = useImagingServices(detail.caseId, active && !readOnly)
  const pathologyServicesQuery = usePathologyServices(
    detail.caseId,
    active && !readOnly && !pathologyDisabled && (
      pathologyComposerOpen || adoptedPathology.length > 0 || pathologySafeDrafts.length > 0
    ),
  )

  const examEntries = examServicesQuery.data?.items ?? []
  const imagingEntries = imagingServicesQuery.data?.items ?? []
  const pathologyServiceById = useMemo(
    () => new Map((pathologyServicesQuery.data?.items ?? []).map(item => [item.service.id, item])),
    [pathologyServicesQuery.data?.items],
  )
  const labReferenceItems = referenceSearch.data?.items ?? []

  // Snapshot the unfiltered empty-query lab catalog so typing a search term in the bottom combobox
  // never wipes or pollutes the high-frequency matrix and quick-add strip.
  const [baselineLabItems, setBaselineLabItems] = useState<readonly LabRefItem[]>([])
  useEffect(() => {
    const items = referenceSearch.data?.items
    if (items === undefined || items.length === 0) return
    if (searchInput.trim() === '' && (lastSearchedQuery === '' || lastSearchedQuery === null)) {
      setBaselineLabItems(items)
    }
  }, [lastSearchedQuery, referenceSearch.data?.items, searchInput])
  const matrixLabItems = baselineLabItems.length > 0 ? baselineLabItems : labReferenceItems

  const examById = useMemo(() => new Map(examEntries.map(entry => [entry.service.id, entry.service])), [examEntries])
  const imagingById = useMemo(() => new Map(imagingEntries.map(entry => [entry.service.id, entry.service])), [imagingEntries])

  const unresolvedLabIds = useMemo(() => {
    const knownInSearch = new Set([
      ...labReferenceItems.map(item => item.id),
      ...(preloadedLabItems ?? []).map(item => item.id),
    ])
    const ids = [...adoptedLab.map(item => item.catalogItemId), ...labSafeDrafts.flatMap((draft) => {
      const parsed = parseAgentLabItem(draft)
      return parsed === undefined ? [] : [parsed.catalogItemId]
    })]
    return [...new Set(ids)].filter(id => !catalogById.has(id) && !displayCacheRef.current.has(id) && !knownInSearch.has(id)).sort()
  }, [adoptedLab, catalogById, labReferenceItems, labSafeDrafts, preloadedLabItems])

  const hydratedLabCatalog = useLaboratoryReferences(detail.caseId, unresolvedLabIds, active)

  const resolveLabDisplay = (catalogItemId: string): CachedLabDisplay => {
    const fromSearch = labReferenceItems.find(item => item.id === catalogItemId)
      ?? baselineLabItems.find(item => item.id === catalogItemId)
      ?? preloadedLabItems?.find(item => item.id === catalogItemId)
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
    const fromRequest = detail.laboratoryRequests?.requests.find(req => req.catalogItemId === catalogItemId)
    const fromRequestName = zh
      ? (fromRequest?.laboratoryService?.nameZh ?? fromRequest?.referenceConcept?.display)
      : (fromRequest?.laboratoryService?.nameEn ?? fromRequest?.laboratoryService?.nameZh ?? fromRequest?.referenceConcept?.display)
    if (fromRequestName) {
      return { display: fromRequestName }
    }
    if (referenceSearch.isFetching || (unresolvedLabIds.includes(catalogItemId) && (hydratedLabCatalog.isPending || hydratedLabCatalog.isFetching))) {
      return { display: zh ? '正在加载项目名称…' : 'Loading test name…' }
    }
    return {
      display: catalogItemId.startsWith('hospital-')
        ? (zh ? '检验项目' : 'Laboratory test')
        : catalogItemId,
    }
  }

  const resolveServiceTitle = (
    kind: 'examination' | 'imaging' | 'pathology',
    serviceId: string,
  ): string => {
    if (kind === 'examination') {
      const name = examById.get(serviceId)?.name
        ?? detail.examinationRequests?.requests.find(req => req.service.id === serviceId)?.service.name
      if (name) return name
      if (examServicesQuery.isPending) return zh ? '正在加载检查名称…' : 'Loading service name…'
      return serviceId.startsWith('hospital-') ? (zh ? '功能检查项目' : 'Examination') : serviceId
    }
    if (kind === 'imaging') {
      const name = imagingById.get(serviceId)?.name
        ?? detail.imagingRequests?.requests.find(req => req.service.id === serviceId)?.service.name
      if (name) return name
      if (imagingServicesQuery.isPending) return zh ? '正在加载检查名称…' : 'Loading service name…'
      return serviceId.startsWith('hospital-') ? (zh ? '放射检查项目' : 'Imaging') : serviceId
    }
    const name = pathologyServiceById.get(serviceId)?.service.name
      ?? detail.pathologyRequests?.requests.find(req => req.service.id === serviceId)?.service.name
    if (name) return name
    if (pathologyServicesQuery.isPending) return zh ? '正在加载项目名称…' : 'Loading service name…'
    return serviceId.startsWith('hospital-') ? (zh ? '病理会诊项目' : 'Pathology') : serviceId
  }

  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const defaultIndication = zh ? DEFAULT_INLINE_INDICATION_ZH : DEFAULT_INLINE_INDICATION_EN

  const adoptedLabById = useMemo(() => new Map(adoptedLab.map(item => [item.catalogItemId, item])), [adoptedLab])
  const adoptedExamById = useMemo(() => new Map(adoptedExam.map(item => [item.serviceId, item])), [adoptedExam])
  const adoptedImagingById = useMemo(() => new Map(adoptedImaging.map(item => [item.serviceId, item])), [adoptedImaging])

  const upsertLab = async (catalogItemId: string, indicationCode: string, meta?: CachedLabDisplay): Promise<boolean> => {
    if (controller === undefined || readOnly || mutationPending) return false
    const existing = adoptedLabById.get(catalogItemId)
    if (adoptedLab.length >= 8 && existing === undefined) {
      setNotice(zh ? '检验待签最多保留 8 项，请先签批或移除项目。' : 'Keep at most eight laboratory tests; sign or remove one first.')
      return false
    }
    if (meta !== undefined) displayCacheRef.current.set(catalogItemId, meta)
    const rowId = existing?.rowId ?? buildSafeChangesetRowId('lab', catalogItemId)
    setEditError(null)
    setNotice('')
    try {
      await controller.enqueueEdit([{
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        action: 'patch',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'investigation.items',
          rowId,
          value: { rowId, catalogItemId, indicationCode },
        }],
      }])
      dismissDraftItem(catalogItemId)
      return true
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      return false
    }
  }

  const upsertService = async (
    kind: 'examination' | 'imaging',
    serviceId: string,
    indication: string,
    expectedRev?: number,
  ): Promise<{ readonly ok: boolean; readonly conflict?: boolean }> => {
    if (controller === undefined || readOnly || mutationPending || indication.trim().length < 2) return { ok: false }
    const existing = kind === 'examination' ? adoptedExamById.get(serviceId) : adoptedImagingById.get(serviceId)
    if (existing === undefined) {
      const entry = kind === 'examination'
        ? examEntries.find(item => item.service.id === serviceId)
        : imagingEntries.find(item => item.service.id === serviceId)
      if (entry !== undefined && !entry.available) return { ok: false }
    }
    const currentCount = kind === 'examination' ? adoptedExam.length : adoptedImaging.length
    if (currentCount >= 8 && existing === undefined) {
      setNotice(zh
        ? `${kind === 'examination' ? '功能检查' : '放射检查'}最多保留 8 项，请先签批或移除项目。`
        : `Keep at most eight ${kind === 'examination' ? 'functional' : 'imaging'} examinations; sign or remove one first.`)
      return { ok: false }
    }
    const rowId = existing?.rowId ?? buildSafeChangesetRowId(kind === 'examination' ? 'exam' : 'img', serviceId)
    setEditError(null)
    setNotice('')
    try {
      await controller.enqueueEdit([{
        groupKind: 'investigation-batch',
        investigationKind: kind,
        action: 'patch',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'investigation.items',
          rowId,
          value: { rowId, serviceId, indication: indication.trim() },
        }],
      }], expectedRev === undefined ? undefined : { expectedRev })
      dismissDraftItem(serviceId)
      return { ok: true }
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      return { ok: false, conflict: error instanceof ApiClientError && error.status === 409 }
    }
  }

  const removeRow = async (kind: 'laboratory' | 'examination' | 'imaging', rowId: string) => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    setNotice('')
    const currentItems = kind === 'laboratory' ? adoptedLab : kind === 'examination' ? adoptedExam : adoptedImaging
    const currentUnadopted = kind === 'laboratory' ? labUnadoptedCount : kind === 'examination' ? examUnadoptedCount : imagingUnadoptedCount
    const remaining = currentItems.filter(item => item.rowId !== rowId)
    try {
      await controller.enqueueEdit([
        remaining.length === 0 && currentUnadopted === 0
          ? { groupKind: 'investigation-batch', investigationKind: kind, action: 'discard-group' }
          : {
              groupKind: 'investigation-batch',
              investigationKind: kind,
              action: 'patch',
              operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId }],
            },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const discardAllPending = async () => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    setNotice('')
    const edits: EditGroupInput[] = []
    if (labGroup !== undefined) edits.push({ groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'discard-group' })
    if (examGroup !== undefined) edits.push({ groupKind: 'investigation-batch', investigationKind: 'examination', action: 'discard-group' })
    if (imagingGroup !== undefined) edits.push({ groupKind: 'investigation-batch', investigationKind: 'imaging', action: 'discard-group' })
    if (edits.length === 0) return
    try {
      await controller.enqueueEdit(edits)
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const handleApplyOrderSet = (draft: OrderSetDraft) => {
    if (controller === undefined || readOnly) {
      return { addedCount: 0, reviewCount: 0 }
    }
    const { edits, laboratory, examination, removedCount, reviewCount } = investigationOrderSetEdits(draft, 'laboratory', controller.changeset)
    for (const candidate of laboratory) {
      displayCacheRef.current.set(candidate.catalogItemId, {
        display: candidate.display,
        ...(candidate.outpatientBilling == null ? {} : { outpatientBilling: candidate.outpatientBilling }),
      })
    }
    if (edits.length > 0) {
      setEditError(null)
      void controller.enqueueEdit(edits).catch((error) => {
        setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      })
    }
    const examDisplay = examination.at(-1)?.display
    return {
      addedCount: laboratory.length + examination.length,
      ...(examDisplay === undefined
        ? {}
        : { extraNote: zh ? `含功能检查「${examDisplay}」` : `Includes functional examination "${examDisplay}"` }),
      removedCount,
      reviewCount,
    }
  }

  const removePathologyRow = async (rowId: string) => {
    if (controller === undefined || readOnly) return
    setPathologyEditError(null)
    const remaining = adoptedPathology.filter(item => item.rowId !== rowId)
    try {
      await controller.enqueueEdit([
        remaining.length === 0 && pathologyUnadoptedCount === 0
          ? { groupKind: 'investigation-batch', investigationKind: 'pathology', action: 'discard-group' }
          : {
              groupKind: 'investigation-batch',
              investigationKind: 'pathology',
              action: 'patch',
              operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId }],
            },
      ])
    } catch (error) {
      setPathologyEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const discardAllPathology = async () => {
    if (controller === undefined || readOnly) return
    setPathologyEditError(null)
    try {
      await controller.enqueueEdit([
        { groupKind: 'investigation-batch', investigationKind: 'pathology', action: 'discard-group' },
      ])
    } catch (error) {
      setPathologyEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  // Unified cross-category autocomplete options across Lab + Exam + Imaging.
  const autocompleteOptions = useMemo<InlineCatalogOption<UnifiedSearchCandidate>[]>(() => {
    const trimmed = searchInput.trim()
    const options: InlineCatalogOption<UnifiedSearchCandidate>[] = []

    for (const item of labReferenceItems) {
      if (trimmed !== '' && !matchesInlineCatalogQuery(trimmed, [
        item.nameZh,
        item.nameEn,
        item.localCode,
        item.referenceConcept.code,
        item.referenceConcept.display,
        item.specimen.display,
      ])) continue
      const display = (zh ? item.nameZh : item.nameEn) ?? item.nameZh
      const container = resolveLaboratorySpecimenContainer({
        referenceCode: item.referenceConcept.code,
        specimen: item.specimen,
        specimenContainer: item.specimenContainer,
      })
      const unpriced = item.outpatientBilling === undefined
      const alreadyAdded = adoptedLabById.has(item.id)
      options.push({
        id: `lab:${item.id}`,
        label: display,
        code: item.referenceConcept.code,
        secondary: `${zh ? '检验' : 'Lab'} · ${item.specimen.display} · ${item.tatMinutes}${zh ? '分钟' : ' min'}`,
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
            : { text: zh ? '检验' : 'Lab', variant: 'info' },
        disabled: unpriced || alreadyAdded,
        item: { kind: 'laboratory', item },
      })
    }

    for (const entry of examEntries) {
      const svc = entry.service
      if (trimmed !== '' && !matchesInlineCatalogQuery(trimmed, [
        svc.name,
        svc.code,
        svc.bodySite,
        svc.method,
        svc.department,
        svc.modality,
      ])) continue
      const alreadyAdded = adoptedExamById.has(svc.id)
      options.push({
        id: `exam:${svc.id}`,
        label: svc.name,
        code: svc.code,
        secondary: `${zh ? '功能检查' : 'Exam'} · ${svc.department} · ${svc.bodySite}`,
        trailing: svc.outpatientBilling !== undefined ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {formatInlinePriceFen(svc.outpatientBilling.priceFen)}
          </span>
        ) : undefined,
        badge: !entry.available
          ? { text: zh ? '本院当前未开展' : 'Unavailable', variant: 'warning' }
          : alreadyAdded
            ? { text: zh ? '已加入' : 'Added', variant: 'secondary' }
            : { text: zh ? '检查' : 'Exam', variant: 'secondary' },
        disabled: !entry.available || alreadyAdded,
        item: { kind: 'examination', available: entry.available, service: svc },
      })
    }

    for (const entry of imagingEntries) {
      const svc = entry.service
      if (trimmed !== '' && !matchesInlineCatalogQuery(trimmed, [
        svc.name,
        svc.code,
        svc.bodySite,
        svc.method,
        svc.department,
        svc.modality,
      ])) continue
      const alreadyAdded = adoptedImagingById.has(svc.id)
      options.push({
        id: `img:${svc.id}`,
        label: svc.name,
        code: svc.code,
        secondary: `${zh ? '放射' : 'Rad'} · ${svc.bodySite} · ${svc.method}`,
        trailing: svc.outpatientBilling !== undefined ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {formatInlinePriceFen(svc.outpatientBilling.priceFen)}
          </span>
        ) : undefined,
        badge: !entry.available
          ? { text: zh ? '本院当前未开展' : 'Unavailable', variant: 'warning' }
          : alreadyAdded
            ? { text: zh ? '已加入' : 'Added', variant: 'secondary' }
            : { text: zh ? '放射' : 'Rad', variant: 'outline' },
        disabled: !entry.available || alreadyAdded,
        item: { kind: 'imaging', available: entry.available, service: svc },
      })
    }

    return options
  }, [adoptedExamById, adoptedImagingById, adoptedLabById, examEntries, imagingEntries, labReferenceItems, searchInput, zh])

  const packSupport = usePackPanelSupport({
    caseId: detail.caseId,
    enabled: active && !propReadOnly,
    kind: 'laboratory',
    revision: recommendationRevision,
    scope: recommendationScope,
  })

  const excludedQuickLabIds = useMemo(() => collectExcludedQuickLabIds({
    adoptedIds: adoptedLabById.keys(),
    agentDraftIds: labSafeDrafts.flatMap((draft) => {
      if (draft.kind !== 'list-add' && draft.kind !== 'fill') return []
      const parsed = parseAgentLabItem(draft)
      return parsed === undefined ? [] : [parsed.catalogItemId]
    }),
    packRows: packSupport.rows,
  }), [adoptedLabById, labSafeDrafts, packSupport.rows])

  const excludedQuickExamIds = useMemo(() => {
    const ids = new Set<string>(adoptedExamById.keys())
    for (const draft of examSafeDrafts) {
      if (draft.kind !== 'list-add' && draft.kind !== 'fill') continue
      const parsed = parseAgentServiceItem(draft, 'exam-agent')
      if (parsed !== undefined) ids.add(parsed.serviceId)
    }
    return ids
  }, [adoptedExamById, examSafeDrafts])

  const excludedQuickImagingIds = useMemo(() => {
    const ids = new Set<string>(adoptedImagingById.keys())
    for (const draft of imagingSafeDrafts) {
      if (draft.kind !== 'list-add' && draft.kind !== 'fill') continue
      const parsed = parseAgentServiceItem(draft, 'img-agent')
      if (parsed !== undefined) ids.add(parsed.serviceId)
    }
    return ids
  }, [adoptedImagingById, imagingSafeDrafts])

  const quickStripItems = useMemo<InlineQuickChipItem[]>(() => {
    const chips: InlineQuickChipItem[] = []
    let labCount = 0
    for (const item of matrixLabItems) {
      if (labCount >= 5) break
      if (item.outpatientBilling === undefined || excludedQuickLabIds.has(item.id)) continue
      const container = resolveLaboratorySpecimenContainer({
        referenceCode: item.referenceConcept.code,
        specimen: item.specimen,
        specimenContainer: item.specimenContainer,
      })
      chips.push({
        id: `lab:${item.id}`,
        label: (zh ? item.nameZh : item.nameEn) ?? item.nameZh,
        leading: <SpecimenCapDot capColor={container.capColor} className="size-2" />,
        disabled: adoptedLab.length >= 8,
      })
      labCount += 1
    }
    let examCount = 0
    for (const entry of examEntries) {
      if (examCount >= 3 || chips.length >= 10) break
      if (!entry.available || excludedQuickExamIds.has(entry.service.id)) continue
      chips.push({
        id: `exam:${entry.service.id}`,
        label: entry.service.name,
        disabled: adoptedExam.length >= 8,
      })
      examCount += 1
    }
    let imagingCount = 0
    for (const entry of imagingEntries) {
      if (imagingCount >= 2 || chips.length >= 10) break
      if (!entry.available || excludedQuickImagingIds.has(entry.service.id)) continue
      chips.push({
        id: `img:${entry.service.id}`,
        label: entry.service.name,
        disabled: adoptedImaging.length >= 8,
      })
      imagingCount += 1
    }
    return chips
  }, [adoptedExam.length, adoptedImaging.length, adoptedLab.length, examEntries, excludedQuickExamIds, excludedQuickImagingIds, excludedQuickLabIds, imagingEntries, matrixLabItems, zh])

  // Aggregate AI drafts across all 3 investigation-batch groups.
  const collectGroupDrafts = (group: ClinicalChangesetGroupView | undefined) =>
    group === undefined ? [] : filterSafeAgentDrafts(group.groupKind, group.agentDrafts)

  const labAllSafe = collectGroupDrafts(labGroup)
  const examAllSafe = collectGroupDrafts(examGroup)
  const imagingAllSafe = collectGroupDrafts(imagingGroup)

  const agentAddRows: InlineInvestigationAgentRow[] = [
    ...labSafeDrafts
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
          issues: extractRowIssues({ rowId: parsed.rowId, draft, previewGroup: labPreviewGroup }),
          onAdopt: (confirmStale: boolean) => {
            if (labGroup) controller?.adoptMutation.mutate({ scope: 'entry', groupId: labGroup.groupId, draftId: draft.draftId, ...(confirmStale ? { confirmStale: true } : {}) })
          },
          onDismiss: () => { if (labGroup) controller?.dismissDraft(labGroup.groupId, draft.draftId) },
        }]
      }),
    ...examSafeDrafts
      .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
      .flatMap((draft) => {
        const parsed = parseAgentServiceItem(draft, 'exam-agent')
        if (parsed === undefined) return []
        const svc = examById.get(parsed.serviceId)
        return [{
          draft,
          rowId: parsed.rowId,
          kind: 'examination' as const,
          title: resolveServiceTitle('examination', parsed.serviceId),
          subtitle: parsed.indication,
          extra: svc ? <InvestigationPrice locale={locale} presentation="inline" price={svc.outpatientBilling} /> : null,
          issues: extractRowIssues({ rowId: parsed.rowId, draft, previewGroup: examPreviewGroup }),
          onAdopt: (confirmStale: boolean) => {
            if (examGroup) controller?.adoptMutation.mutate({ scope: 'entry', groupId: examGroup.groupId, draftId: draft.draftId, ...(confirmStale ? { confirmStale: true } : {}) })
          },
          onDismiss: () => { if (examGroup) controller?.dismissDraft(examGroup.groupId, draft.draftId) },
        }]
      }),
    ...imagingSafeDrafts
      .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
      .flatMap((draft) => {
        const parsed = parseAgentServiceItem(draft, 'img-agent')
        if (parsed === undefined) return []
        const svc = imagingById.get(parsed.serviceId)
        return [{
          draft,
          rowId: parsed.rowId,
          kind: 'imaging' as const,
          title: resolveServiceTitle('imaging', parsed.serviceId),
          subtitle: parsed.indication,
          extra: svc ? <InvestigationPrice locale={locale} presentation="inline" price={svc.outpatientBilling} /> : null,
          issues: extractRowIssues({ rowId: parsed.rowId, draft, previewGroup: imagingPreviewGroup }),
          onAdopt: (confirmStale: boolean) => {
            if (imagingGroup) controller?.adoptMutation.mutate({ scope: 'entry', groupId: imagingGroup.groupId, draftId: draft.draftId, ...(confirmStale ? { confirmStale: true } : {}) })
          },
          onDismiss: () => { if (imagingGroup) controller?.dismissDraft(imagingGroup.groupId, draft.draftId) },
        }]
      }),
  ]

  const allGroupDraftPairs: Array<{ readonly group: ClinicalChangesetGroupView; readonly draft: ChangesetAgentDraftEntry }> = [
    ...(labGroup ? labAllSafe.map(draft => ({ group: labGroup, draft })) : []),
    ...(examGroup ? examAllSafe.map(draft => ({ group: examGroup, draft })) : []),
    ...(imagingGroup ? imagingAllSafe.map(draft => ({ group: imagingGroup, draft })) : []),
  ]
  const incompletePairs = allGroupDraftPairs.filter(({ draft }) =>
    draft.precheck.status === 'blocked'
    || (draft.kind === 'list-add' && !agentAddRows.some(row => row.draft.draftId === draft.draftId)),
  )
  const incompleteIds = new Set(incompletePairs.map(({ draft }) => draft.draftId))
  const availablePairs = allGroupDraftPairs.filter(({ draft }) => !incompleteIds.has(draft.draftId))
  const eligiblePairs = availablePairs.filter(({ draft }) => !draft.stale && !draft.committedRow)
  const visibleAgentAddRows = agentAddRows.filter(row => !incompleteIds.has(row.draft.draftId))
  const expiredRemovalPairs = availablePairs.filter(({ draft }) => draft.kind === 'list-remove' && draft.committedRow)

  const removeDraftByKey = new Map<string, { readonly group: ClinicalChangesetGroupView; readonly draft: ChangesetAgentDraftEntry }>()
  for (const pair of availablePairs) {
    if (pair.draft.kind === 'list-remove' && !pair.draft.committedRow && pair.draft.rowId !== undefined) {
      const kind = pair.group.investigationKind ?? 'laboratory'
      removeDraftByKey.set(`${kind}:${pair.draft.rowId}`, pair)
    }
  }

  const latestTurnId = latestTurnIdInGroup(labGroup) ?? latestTurnIdInGroup(examGroup) ?? latestTurnIdInGroup(imagingGroup)

  const adoptedRows: InlineInvestigationAdoptedRow[] = [
    ...adoptedLab.map((item) => {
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
      const removePair = removeDraftByKey.get(`laboratory:${item.rowId}`)
      return {
        rowId: item.rowId,
        kind: 'laboratory' as const,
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
                      if (code !== item.indicationCode) void upsertLab(item.catalogItemId, code, info)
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
            <ListRowFieldDrafts group={labGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={labPreviewGroup} />
            <PendingIndicationLine
              catalogItemId={item.catalogItemId}
              revision={recommendationRevision}
              scope={recommendationScope}
              target={{ caseId: detail.caseId, kind: 'outpatient' }}
            />
          </>
        ),
        previewGroup: labPreviewGroup,
        removeDraft: removePair?.draft,
        onRemove: () => { void removeRow('laboratory', item.rowId) },
        onAdoptRemove: removePair === undefined ? undefined : (confirmStale: boolean) => {
          controller?.adoptMutation.mutate({ scope: 'entry', groupId: removePair.group.groupId, draftId: removePair.draft.draftId, ...(confirmStale ? { confirmStale: true } : {}) })
        },
        onDismissRemove: removePair === undefined ? undefined : () => {
          controller?.dismissDraft(removePair.group.groupId, removePair.draft.draftId)
        },
      }
    }),
    ...adoptedExam.map((item) => {
      const svc = examById.get(item.serviceId)
      const title = resolveServiceTitle('examination', item.serviceId)
      const removePair = removeDraftByKey.get(`examination:${item.rowId}`)
      return {
        rowId: item.rowId,
        kind: 'examination' as const,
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
            onCommit={(next, opts) => upsertService('examination', item.serviceId, next, opts.expectedRev)}
            value={item.indication}
          />
        ),
        extra: (
          <>
            <ListRowFieldDrafts group={examGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={examPreviewGroup} />
            <PendingIndicationLine
              catalogItemId={item.serviceId}
              revision={detail.encounter.versionId}
              scope={recommendationScope}
              target={{ caseId: detail.caseId, kind: 'outpatient' }}
            />
          </>
        ),
        previewGroup: examPreviewGroup,
        removeDraft: removePair?.draft,
        onRemove: () => { void removeRow('examination', item.rowId) },
        onAdoptRemove: removePair === undefined ? undefined : (confirmStale: boolean) => {
          controller?.adoptMutation.mutate({ scope: 'entry', groupId: removePair.group.groupId, draftId: removePair.draft.draftId, ...(confirmStale ? { confirmStale: true } : {}) })
        },
        onDismissRemove: removePair === undefined ? undefined : () => {
          controller?.dismissDraft(removePair.group.groupId, removePair.draft.draftId)
        },
      }
    }),
    ...adoptedImaging.map((item) => {
      const svc = imagingById.get(item.serviceId)
      const title = resolveServiceTitle('imaging', item.serviceId)
      const removePair = removeDraftByKey.get(`imaging:${item.rowId}`)
      return {
        rowId: item.rowId,
        kind: 'imaging' as const,
        title,
        code: svc?.code,
        specimenText: svc ? `${svc.bodySite} · ${svc.modality}` : (zh ? '放射科' : 'Radiology'),
        tatOrMethodText: svc?.method,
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
            onCommit={(next, opts) => upsertService('imaging', item.serviceId, next, opts.expectedRev)}
            value={item.indication}
          />
        ),
        extra: (
          <>
            <ListRowFieldDrafts group={imagingGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={imagingPreviewGroup} />
            <PendingIndicationLine
              catalogItemId={item.serviceId}
              revision={recommendationRevision}
              scope={recommendationScope}
              target={{ caseId: detail.caseId, kind: 'outpatient' }}
            />
          </>
        ),
        previewGroup: imagingPreviewGroup,
        removeDraft: removePair?.draft,
        onRemove: () => { void removeRow('imaging', item.rowId) },
        onAdoptRemove: removePair === undefined ? undefined : (confirmStale: boolean) => {
          controller?.adoptMutation.mutate({ scope: 'entry', groupId: removePair.group.groupId, draftId: removePair.draft.draftId, ...(confirmStale ? { confirmStale: true } : {}) })
        },
        onDismissRemove: removePair === undefined ? undefined : () => {
          controller?.dismissDraft(removePair.group.groupId, removePair.draft.draftId)
        },
      }
    }),
  ]

  const footerEntries: SpecimenFooterEntry[] = [
    ...adoptedLab.map((item) => {
      const info = resolveLabDisplay(item.catalogItemId)
      return {
        id: item.rowId,
        kind: 'laboratory' as const,
        referenceCode: info.code,
        specimen: info.specimen,
        specimenContainer: info.specimenContainer,
        priceFen: info.outpatientBilling?.priceFen,
      }
    }),
    ...adoptedExam.map((item) => {
      const svc = examById.get(item.serviceId)
      return {
        id: item.rowId,
        kind: 'examination' as const,
        departmentLabel: svc?.department ?? (zh ? '功能检查' : 'Functional exam'),
        priceFen: svc?.outpatientBilling?.priceFen,
      }
    }),
    ...adoptedImaging.map((item) => {
      const svc = imagingById.get(item.serviceId)
      return {
        id: item.rowId,
        kind: 'imaging' as const,
        departmentLabel: svc?.department ?? (zh ? '放射科' : 'Radiology'),
        priceFen: svc?.outpatientBilling?.priceFen,
      }
    }),
  ]

  // Unified issued requests across Lab / Exam / Imaging / Pathology.
  const labRequestName = (request: LaboratoryRequest) => {
    const item = catalogById.get(request.catalogItemId)
    return (zh ? item?.nameZh : item?.nameEn)
      ?? (zh ? request.laboratoryService?.nameZh : request.laboratoryService?.nameEn)
      ?? request.referenceConcept?.display ?? request.catalogItemId
  }

  const rawIssuedEntries: UnifiedIssuedEntry[] = [
    ...(detail.laboratoryRequests?.requests ?? []).map(request => ({
      key: `laboratory:${request.id}`,
      kind: 'laboratory' as const,
      request,
      title: labRequestName(request),
    })),
    ...(detail.examinationRequests?.requests ?? []).map(request => ({
      key: `examination:${request.id}`,
      kind: 'examination' as const,
      request,
      title: request.service.name,
    })),
    ...(detail.imagingRequests?.requests ?? []).map(request => ({
      key: `imaging:${request.id}`,
      kind: 'imaging' as const,
      request,
      title: request.service.name,
    })),
    ...(detail.pathologyRequests?.requests ?? []).map(request => ({
      key: `pathology:${request.id}`,
      kind: 'pathology' as const,
      request,
      title: request.service.name,
    })),
  ]

  // 默认「全部」视图下优先置顶待查看报告，其余按原始类别顺序排列。
  const issuedEntries: UnifiedIssuedEntry[] = [
    ...rawIssuedEntries.filter(entry => investigationProgress(entry.request, actionContext, locale).unread),
    ...rawIssuedEntries.filter(entry => !investigationProgress(entry.request, actionContext, locale).unread),
  ]

  const activeIssued = issuedEntries.find(entry => entry.key === selectedIssuedKey) ?? issuedEntries[0]

  const pathologyAdoptedRows = adoptedPathology.map((item) => {
    const entry = pathologyServiceById.get(item.serviceId)
    const procedure = entry?.sourceProcedures.find(proc => proc.sourceReference === item.sourceProcedureReference)
    return {
      rowId: item.rowId,
      title: resolveServiceTitle('pathology', item.serviceId),
      subtitle: item.purpose,
      extra: (
        <>
          <ListRowFieldDrafts group={pathologyGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={pathologyPreviewGroup} />
          <p className="text-xs text-muted-foreground">
            {zh ? '送检手术：' : 'Source procedure: '}
            {procedure === undefined ? item.sourceProcedureReference : formatPathologyProcedureLabel(procedure)}
          </p>
          <InvestigationPrice locale={locale} presentation="inline" price={entry?.service.outpatientBilling ?? undefined} />
        </>
      ),
    }
  })

  const pathologyAgentAddRows = pathologySafeDrafts
    .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
    .flatMap((draft) => {
      const parsed = parseAgentPathologyItem(draft)
      if (parsed === undefined) return []
      const entry = pathologyServiceById.get(parsed.serviceId)
      const procedure = entry?.sourceProcedures.find(proc => proc.sourceReference === parsed.sourceProcedureReference)
      return [{
        draft,
        rowId: parsed.rowId,
        title: resolveServiceTitle('pathology', parsed.serviceId),
        subtitle: parsed.purpose,
        extra: (
          <>
            <p className="text-xs text-muted-foreground">
              {zh ? '送检手术：' : 'Source procedure: '}
              {procedure === undefined ? parsed.sourceProcedureReference : formatPathologyProcedureLabel(procedure)}
            </p>
            <InvestigationPrice locale={locale} presentation="inline" price={entry?.service.outpatientBilling ?? undefined} />
          </>
        ),
      }]
    })

  const showPendingPathologyBlock = !pathologyDisabled && (
    adoptedPathology.length > 0
    || pathologySafeDrafts.length > 0
    || pathologyEditError !== null
  )
  const pathologyPendingCount = adoptedPathology.length + pathologyUnadoptedCount

  const addRowControl = (
    <InlineCatalogAddRow
      agentResponsibility
      catalogType="investigation"
      disabled={mutationPending}
      emptyText={zh ? '没有匹配的检验、功能检查或放射项目' : 'No matching laboratory, examination, or imaging items'}
      errorMessage={referenceSearch.isError ? (zh ? '无法加载本院检验目录' : 'Unable to load the hospital laboratory catalog') : null}
      headerHint={zh ? '跨类直搜：检验 / 功能检查 / 放射（支持拼音与编码）' : 'Cross-category search: Lab / Exam / Radiology'}
      inputAriaLabel={zh ? '搜索并添加检验检查项目' : 'Search and add investigation item'}
      items={autocompleteOptions}
      loading={referenceSearch.isFetching || examServicesQuery.isFetching || imagingServicesQuery.isFetching}
      onOpenChange={setSearchOpen}
      onRetry={() => {
        referenceSearch.onSearch(lastSearchedQuery ?? searchInput.trim(), 1)
        void examServicesQuery.refetch()
        void imagingServicesQuery.refetch()
      }}
      onSelect={async (candidate) => {
        if (candidate.kind === 'laboratory') {
          if (candidate.item.outpatientBilling === undefined) return false
          return upsertLab(candidate.item.id, candidate.item.allowedIndicationCodes[0] ?? 'clinical-evaluation', {
            allowedIndicationCodes: candidate.item.allowedIndicationCodes,
            code: candidate.item.referenceConcept.code,
            display: (zh ? candidate.item.nameZh : candidate.item.nameEn) ?? candidate.item.nameZh,
            outpatientBilling: candidate.item.outpatientBilling,
            specimen: candidate.item.specimen,
            specimenContainer: candidate.item.specimenContainer,
            tatMinutes: candidate.item.tatMinutes,
          })
        }
        if (!candidate.available) return false
        return (await upsertService(candidate.kind, candidate.service.id, defaultIndication)).ok
      }}
      onValueChange={setSearchInput}
      placeholder={zh ? '搜索检验、功能检查或放射名称/拼音/编码（/ 聚焦）…' : 'Search lab, exam, or imaging (press /)…'}
      retryLabel={zh ? '重试' : 'Retry'}
      value={searchInput}
    />
  )

  const handleAdoptAll = () => {
    const byGroup = new Map<string, string[]>()
    for (const { group, draft } of eligiblePairs) {
      const list = byGroup.get(group.groupId) ?? []
      list.push(draft.draftId)
      byGroup.set(group.groupId, list)
    }
    for (const [groupId, draftIds] of byGroup) {
      controller?.adoptMutation.mutate({ scope: 'section', groupId, draftIds })
    }
  }

  const orderSet = useOrderSetApplier({
    disabled: readOnly || mutationPending,
    itemKinds: ['laboratory', 'examination'],
    locale,
    onApply: handleApplyOrderSet,
    target: { caseId: detail.caseId, scope: 'outpatient' },
  })

  const handleOpenPathology = () => {
    setPathologyComposerOpen(true)
  }

  const pending = (
    <section
      aria-label={zh ? '待签批检验检查' : 'Pending investigations'}
      className="flex min-w-0 flex-col gap-2.5"
      data-changeset-section="investigation-all"
    >
      <InlineInvestigationTable
        addRowControl={addRowControl}
        adoptedRows={adoptedRows}
        agentAddRows={visibleAgentAddRows}
        capCountText={zh ? `待签 ${adoptedRows.length} 项` : `${adoptedRows.length} pending`}
        emptyText={zh ? '暂无待签批检验检查项目' : 'No pending investigations'}
        errorMessage={editError}
        expiredRemovals={expiredRemovalPairs.map(pair => pair.draft)}
        feedbackStrip={!readOnly ? <OrderSetFeedbackBanner applier={orderSet} /> : undefined}
        footerEntries={footerEntries}
        headerExtra={!readOnly && !pathologyDisabled ? (
          <Button
            className="h-7 gap-1.5 text-xs"
            data-agent-catalog-trigger="pathology"
            disabled={mutationPending || adoptedPathology.length >= 8}
            onClick={handleOpenPathology}
            size="xs"
            type="button"
            variant="outline"
          >
            <MicroscopeIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '病理会诊' : 'Pathology'}</span>
            {pathologyPendingCount > 0 ? (
              <Badge className="px-1.5 tabular-nums" variant="secondary">{pathologyPendingCount}</Badge>
            ) : null}
          </Button>
        ) : undefined}
        incompleteDrafts={incompletePairs.map(pair => pair.draft)}
        locale={locale}
        notice={notice}
        onAdoptAll={handleAdoptAll}
        onDiscardAll={() => { void discardAllPending() }}
        onDismissExpiredRemoval={(draft) => {
          const pair = expiredRemovalPairs.find(entry => entry.draft.draftId === draft.draftId)
          if (pair) controller?.dismissDraft(pair.group.groupId, draft.draftId)
        }}
        onDismissIncomplete={(draft) => {
          const pair = incompletePairs.find(entry => entry.draft.draftId === draft.draftId)
          if (pair) controller?.dismissDraft(pair.group.groupId, draft.draftId)
        }}
        onQuickPick={(chipId) => {
          if (chipId.startsWith('lab:')) {
            const id = chipId.slice(4)
            const svc = matrixLabItems.find(item => item.id === id) ?? labReferenceItems.find(item => item.id === id)
            if (svc && svc.outpatientBilling !== undefined) {
              void upsertLab(svc.id, svc.allowedIndicationCodes[0] ?? 'clinical-evaluation', {
                allowedIndicationCodes: svc.allowedIndicationCodes,
                code: svc.referenceConcept.code,
                display: (zh ? svc.nameZh : svc.nameEn) ?? svc.nameZh,
                outpatientBilling: svc.outpatientBilling,
                specimen: svc.specimen,
                specimenContainer: svc.specimenContainer,
                tatMinutes: svc.tatMinutes,
              })
            }
          } else if (chipId.startsWith('exam:')) {
            void upsertService('examination', chipId.slice(5), defaultIndication)
          } else if (chipId.startsWith('img:')) {
            void upsertService('imaging', chipId.slice(4), defaultIndication)
          }
        }}
        onUndoTurn={turnId => { controller?.dismissMutation.mutate({ mode: 'turn', turnId }) }}
        pending={mutationPending}
        quickItems={quickStripItems}
        quickLeading={!readOnly && orderSet.hasOptions ? <OrderSetQuickChips applier={orderSet} /> : undefined}
        readOnly={readOnly}
        sectionDraftToolbarProps={{
          adoptAllLabel: eligiblePairs.every(pair => pair.draft.kind === 'list-add') ? (zh ? '全部加入' : 'Add all') : (zh ? '全部采纳' : 'Adopt all'),
          hasNonStaleDrafts: eligiblePairs.length > 0,
          latestTurnId,
          unadoptedCount: eligiblePairs.length,
        }}
      />
      {showPendingPathologyBlock ? (
        <OutpatientInvestigationDraftList
          adoptedRows={pathologyAdoptedRows}
          agentAddRows={pathologyAgentAddRows}
          emptyText={zh ? '暂无待签批病理会诊' : 'No pending pathology consultations'}
          errorMessage={pathologyComposerOpen ? null : pathologyEditError}
          group={pathologyGroup}
          headerActions={readOnly ? null : (
            <Button
              disabled={mutationPending || adoptedPathology.length >= 8}
              onClick={handleOpenPathology}
              size="xs"
              type="button"
              variant="outline"
            >
              <PlusIcon aria-hidden="true" data-icon="inline-start" />
              {zh ? '添加病理会诊' : 'Add pathology consultation'}
            </Button>
          )}
          investigationKind="pathology"
          locale={locale}
          onAdoptDraft={(draft, confirmStale) => {
            if (pathologyGroup !== undefined) {
              controller?.adoptMutation.mutate({
                scope: 'entry',
                groupId: pathologyGroup.groupId,
                draftId: draft.draftId,
                ...(confirmStale ? { confirmStale: true } : {}),
              })
            }
          }}
          onDiscardAllAdopted={() => { void discardAllPathology() }}
          onDismissDraft={(draftId) => {
            if (pathologyGroup) controller?.dismissDraft(pathologyGroup.groupId, draftId)
          }}
          onRemoveAdoptedRow={(rowId) => { void removePathologyRow(rowId) }}
          onUndoTurn={(turnId) => {
            controller?.dismissMutation.mutate({ mode: 'turn', turnId })
          }}
          pending={mutationPending}
          previewGroup={pathologyPreviewGroup}
          readOnly={readOnly}
          regionLabel={zh ? '待签批病理会诊' : 'Pending pathology consultations'}
        />
      ) : null}
      {!readOnly && !pathologyDisabled && pathologyComposerOpen ? (
        <SectionErrorBoundary locale={locale} resetKey={detail.caseId} variant="inline">
          <Suspense fallback={null}>
            <DoctorDraftEditorScope id={undefined} open={pathologyComposerOpen}>
              {commit => (
                <LazyPathologyComposerDialog
                  addedItems={adoptedPathology.map(item => resolveServiceTitle('pathology', item.serviceId))}
                  draftPending={mutationPending}
                  loadError={pathologyServicesQuery.isError}
                  loading={pathologyServicesQuery.isPending}
                  locale={locale}
                  notice={pathologyEditError ?? pathologyNotice}
                  onConfirm={async ({ purpose, procedureReference, serviceId }) => {
                    if (controller === undefined || readOnly) return false
                    if (adoptedPathology.length >= 8 && !adoptedPathology.some(item => item.serviceId === serviceId)) {
                      setPathologyNotice(zh ? '最多保留 8 项，请先签批或移除项目。' : 'Keep at most eight consultations; sign or remove one first.')
                      return false
                    }
                    const service = pathologyServicesQuery.data?.items.find(item => item.available && item.service.id === serviceId)?.service
                    if (service === undefined) return false
                    const rowId = buildSafeChangesetRowId('path', serviceId)
                    setPathologyEditError(null)
                    setPathologyNotice('')
                    try {
                      await controller.enqueueEdit([
                        {
                          groupKind: 'investigation-batch',
                          investigationKind: 'pathology',
                          action: 'patch',
                          operations: [
                            {
                              kind: 'upsert-row',
                              fieldPath: 'investigation.items',
                              rowId,
                              value: {
                                rowId,
                                serviceId,
                                purpose: purpose.trim(),
                                sourceProcedureReference: procedureReference,
                              },
                            },
                          ],
                        },
                      ])
                    } catch (error) {
                      setPathologyEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
                      return false
                    }
                    commit()
                    dismissDraftItem(serviceId)
                    return true
                  }}
                  onOpenChange={setPathologyComposerOpen}
                  onRetryLoad={() => { void pathologyServicesQuery.refetch() }}
                  open={pathologyComposerOpen}
                  services={pathologyServicesQuery.data?.items}
                />
              )}
            </DoctorDraftEditorScope>
          </Suspense>
        </SectionErrorBoundary>
      ) : null}
      {readOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} />}
      <OutpatientPackSuggestionsSection
        adoptedCatalogItemIds={new Set(adoptedLab.map(item => item.catalogItemId))}
        caseId={detail.caseId}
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
    <div className="min-w-0 outline-none" id={elementId} tabIndex={-1}>
      <InvestigationRequestWorkspace
        entry={null}
        locale={locale}
        onSelectRequest={(key) => {
          setSelectedIssuedKey(key)
          const entry = issuedEntries.find(item => item.key === key)
          if (entry !== undefined) onSelectRequest?.(entry.kind, entry.request.id)
        }}
        pending={pending}
        requests={issuedEntries.map(entry => ({
          category: entry.kind,
          categoryLabel: investigationCategoryLabel(entry.kind, locale),
          id: entry.key,
          title: entry.title,
          ...investigationProgress(entry.request, actionContext, locale),
          inProgress: ['issued', 'accepted', 'in-progress'].includes(entry.request.status),
        }))}
        selectedRequestId={activeIssued?.key}
      >
        {activeIssued === undefined ? null : activeIssued.kind === 'laboratory' ? (
          <section aria-label={activeIssued.title} className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{activeIssued.title}</h3>
              <Badge variant="outline">{investigationProgress(activeIssued.request, actionContext, locale).statusLabel}</Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {messages.laboratoryIndication}: {indicationLabel(activeIssued.request.indicationCode, messages)}
            </p>
            <InvestigationBilling billing={activeIssued.request.billing} locale={locale} />
            {activeIssued.request.generationError === undefined ? null : (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{outpatientInvestigationErrorMessage(activeIssued.request.generationError.code, locale)}</AlertTitle>
              </Alert>
            )}
            {activeIssued.request.status === 'in-progress' ? (
              <Alert>
                <RefreshCwIcon aria-hidden="true" className="animate-spin" />
                <AlertTitle>{messages.laboratoryResultPending}</AlertTitle>
              </Alert>
            ) : null}
            {actionContext?.onRead && activeIssued.request.report ? (
              <Button onClick={() => actionContext.onRead?.(activeIssued.request.report!.diagnosticReportId)} size="sm" variant="outline">
                {zh ? '阅读' : 'Read'}
              </Button>
            ) : null}
            {activeIssued.request.report === undefined ? null : (
              <SectionErrorBoundary locale={locale} resetKey={activeIssued.request.id} variant="inline">
                <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                  <LazyLaboratoryRequestReport
                    correctionAction={laboratoryActions.correct}
                    itemName={activeIssued.title}
                    key={`unified-lab-report:${activeIssued.request.id}:${activeIssued.request.report.diagnosticReportId}`}
                    locale={locale}
                    messages={messages}
                    readOnly={propReadOnly}
                    request={activeIssued.request}
                    selectedReportId={selectedReportId}
                    showCorrection={showCorrection}
                  />
                </Suspense>
              </SectionErrorBoundary>
            )}
          </section>
        ) : activeIssued.kind === 'examination' ? (
          <div className="flex flex-col gap-3">
            <h4>{activeIssued.request.service.name}</h4>
            <p>{activeIssued.request.indication} · {investigationProgress(activeIssued.request, actionContext, locale).statusLabel}</p>
            {activeIssued.request.billing ? <InvestigationBilling billing={activeIssued.request.billing} locale={locale} /> : null}
            {activeIssued.request.generationError ? (
              <Alert variant="destructive">
                <AlertTitle>{zh ? '未取得报告' : 'No report'}</AlertTitle>
                <AlertDescription>{outpatientInvestigationErrorMessage(activeIssued.request.generationError.code, locale)}</AlertDescription>
              </Alert>
            ) : null}
            {activeIssued.request.report ? <ExaminationReportText locale={locale} outpatient report={activeIssued.request.report} /> : null}
            {actionContext?.onRead && activeIssued.request.report ? (
              <Button onClick={() => actionContext.onRead?.(activeIssued.request.report!.diagnosticReportId)} size="sm" variant="outline">
                {zh ? '阅读' : 'Read'}
              </Button>
            ) : null}
          </div>
        ) : activeIssued.kind === 'imaging' ? (
          <div aria-label={zh ? '放射申请详情' : 'Imaging request details'} role="region">
            <SectionErrorBoundary locale={locale} resetKey={activeIssued.request.id} variant="inline">
              <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                <LazyImagingRequestList
                  actionContext={actionContext}
                  actions={imagingActions}
                  active={active}
                  locale={locale}
                  readOnly={propReadOnly}
                  requests={[activeIssued.request]}
                  selectedReportId={selectedReportId}
                />
              </Suspense>
            </SectionErrorBoundary>
          </div>
        ) : pathologyActions === undefined ? (
          <div className="flex flex-col gap-2">
            <h4>{activeIssued.request.service.name}</h4>
            <p className="text-xs text-muted-foreground">{activeIssued.request.purpose}</p>
          </div>
        ) : (
          <div aria-label={zh ? '病理会诊申请详情' : 'Pathology consultation details'} role="region">
            <SectionErrorBoundary locale={locale} resetKey={activeIssued.request.id} variant="inline">
              <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                <LazyPathologyRequestList
                  actionContext={actionContext}
                  actions={pathologyActions}
                  active={active}
                  locale={locale}
                  readOnly={propReadOnly}
                  requests={[activeIssued.request]}
                  selectedReportId={selectedReportId}
                />
              </Suspense>
            </SectionErrorBoundary>
          </div>
        )}
      </InvestigationRequestWorkspace>
    </div>
  )
}
