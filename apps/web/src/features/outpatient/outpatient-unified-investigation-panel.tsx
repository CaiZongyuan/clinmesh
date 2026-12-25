import { resolveLaboratorySpecimenContainer } from '@clinmesh/core/laboratory-specimen-container'
import {
  laboratoryBatchItemSchema,
  serviceIndicationBatchItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetGroupView,
  type EditGroupInput,
  type LaboratoryBatchItem,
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
} from '@clinmesh/contracts/his'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { CheckIcon, CircleAlertIcon, MicroscopeIcon, RefreshCwIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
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
import { OrderSetSelectorBar } from '../pharmacy/index.ts'
import type { ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'
import { useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import {
  ImagingRequestList,
  type ImagingPageActions,
} from './imaging-page.tsx'
import {
  InlineCatalogAddRow,
  InlineCellPillPopover,
  type InlineCatalogOption,
  type InlineQuickChipItem,
} from './inline-order-grid.tsx'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'
import { investigationStage } from './investigation-overview.tsx'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import { labDraftEdit, parseAdoptedLabItems } from './laboratory-draft.ts'
import {
  LaboratoryRequestReport,
  type LaboratoryPageActions,
} from './laboratory-page.tsx'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import {
  DEFAULT_INLINE_INDICATION_EN,
  DEFAULT_INLINE_INDICATION_ZH,
  HighFrequencyInvestigationMatrix,
  InlineIndicationTextCell,
  InlineInvestigationTable,
  SpecimenCapDot,
  formatInlinePriceFen,
  type InlineInvestigationAdoptedRow,
  type InlineInvestigationAgentRow,
  type InvestigationMatrixGroup,
  type InvestigationMatrixItem,
  type SpecimenFooterEntry,
} from './outpatient-inline-investigation-grid.tsx'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import { investigationOrderSetEdits } from './outpatient-order-set-edits.ts'
import {
  useExaminationServices,
  useImagingServices,
  useLaboratoryReferences,
} from './outpatient-reference-queries.ts'
import { OutpatientPackSuggestionsSection } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import { collectExcludedQuickLabIds } from './pack-suggestion-model.ts'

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
 * 门诊「检验」页签统一跨类 A+ 工作区（全部高频：检验 + 功能检查 + 放射检查）：
 * - 可折叠 3 列高频勾选板（有回报报告时默认收起），点击即时写入对应 `investigation-batch` 草稿组；
 * - 跨类统一可变表格 + 末行三类直搜（自动按类别路由草稿组，各组独立 8 项上限）；
 * - 表尾复用 `@clinmesh/core/laboratory-specimen-container` 汇总采血管管帽、科室数与预估总价；
 * - 病理会诊保持独立弹窗入口，报告阅读继续走 `OutpatientReportReader`。
 */
export function OutpatientUnifiedInvestigationPanel({
  active,
  actionContext,
  detail,
  imagingActions,
  laboratoryActions,
  laboratoryCatalog,
  locale,
  messages,
  onOpenPathology,
  onSelectRequest,
  orderGate,
  pathologyDisabled,
  readOnly: propReadOnly,
  recommendationRevision,
  recommendationScope,
  referenceSearch,
  selectedReportId,
  showCorrection,
}: {
  readonly active: boolean
  readonly actionContext?: OutpatientInvestigationActionContext | undefined
  readonly detail: DoctorCaseDetail
  readonly imagingActions: ImagingPageActions
  readonly laboratoryActions: LaboratoryPageActions
  readonly laboratoryCatalog: ClinicalCatalog['laboratory']
  readonly locale: WorkspaceLocale
  readonly messages: WorkspaceMessages
  readonly onOpenPathology?: (() => void) | undefined
  readonly onSelectRequest?: ((category: 'laboratory' | 'examination' | 'imaging', requestId: string) => void) | undefined
  readonly orderGate?: OutpatientOrderPrerequisiteGate | undefined
  readonly pathologyDisabled: boolean
  readonly readOnly: boolean
  readonly recommendationRevision?: string | undefined
  readonly recommendationScope?: string | undefined
  readonly referenceSearch: ReferenceCatalogSearches['laboratory']
  readonly selectedReportId?: string | undefined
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

  const findPreviewGroup = (group: ClinicalChangesetGroupView | undefined) =>
    group === undefined || previewResult === null
      ? undefined
      : previewResult.groups.find(entry => entry.groupId === group.groupId)

  const labPreviewGroup = findPreviewGroup(labGroup)
  const examPreviewGroup = findPreviewGroup(examGroup)
  const imagingPreviewGroup = findPreviewGroup(imagingGroup)

  const adoptedLab = useMemo(() => parseAdoptedLabItems(labGroup?.payload.items), [labGroup?.payload.items])
  const adoptedExam = useMemo(() => parseAdoptedServiceItems(examGroup?.payload.items), [examGroup?.payload.items])
  const adoptedImaging = useMemo(() => parseAdoptedServiceItems(imagingGroup?.payload.items), [imagingGroup?.payload.items])

  const labSafeDrafts = useMemo(() => resolveListRowDisplayDrafts(labGroup), [labGroup])
  const examSafeDrafts = useMemo(() => resolveListRowDisplayDrafts(examGroup), [examGroup])
  const imagingSafeDrafts = useMemo(() => resolveListRowDisplayDrafts(imagingGroup), [imagingGroup])

  const labUnadoptedCount = countSafeUnadoptedDraftsInGroup(labGroup)
  const examUnadoptedCount = countSafeUnadoptedDraftsInGroup(examGroup)
  const imagingUnadoptedCount = countSafeUnadoptedDraftsInGroup(imagingGroup)

  const [matrixOpen, setMatrixOpen] = useState(() => investigationStage(detail) === 'order')
  const [searchInput, setSearchInput] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [lastSearchedQuery, setLastSearchedQuery] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const [selectedIssuedKey, setSelectedIssuedKey] = useState<string>()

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

  const examEntries = examServicesQuery.data?.items ?? []
  const imagingEntries = imagingServicesQuery.data?.items ?? []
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
    const knownInSearch = new Set(labReferenceItems.map(item => item.id))
    const ids = [...adoptedLab.map(item => item.catalogItemId), ...labSafeDrafts.flatMap((draft) => {
      const parsed = parseAgentLabItem(draft)
      return parsed === undefined ? [] : [parsed.catalogItemId]
    })]
    return [...new Set(ids)].filter(id => !catalogById.has(id) && !displayCacheRef.current.has(id) && !knownInSearch.has(id)).sort()
  }, [adoptedLab, catalogById, labReferenceItems, labSafeDrafts])

  const hydratedLabCatalog = useLaboratoryReferences(detail.caseId, unresolvedLabIds, active)

  const resolveLabDisplay = (catalogItemId: string): CachedLabDisplay => {
    const fromSearch = labReferenceItems.find(item => item.id === catalogItemId)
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

  // 3-column high-frequency matrix: Col 1 Whole blood/urgent labs, Col 2 Serum/biochem/other labs, Col 3 Functional exam & Radiology.
  const matrixGroups = useMemo<InvestigationMatrixGroup[]>(() => {
    const col1: InvestigationMatrixItem[] = []
    const col2: InvestigationMatrixItem[] = []
    const col3: InvestigationMatrixItem[] = []

    for (const item of matrixLabItems.slice(0, 14)) {
      const container = resolveLaboratorySpecimenContainer({
        referenceCode: item.referenceConcept.code,
        specimen: item.specimen,
        specimenContainer: item.specimenContainer,
      })
      const checked = adoptedLabById.has(item.id)
      const unpriced = item.outpatientBilling === undefined
      const tile: InvestigationMatrixItem = {
        id: item.id,
        kind: 'laboratory',
        name: (zh ? item.nameZh : item.nameEn) ?? item.nameZh,
        code: item.referenceConcept.code,
        checked,
        capColor: container.capColor,
        priceFen: item.outpatientBilling?.priceFen,
        disabled: unpriced || (!checked && adoptedLab.length >= 8),
        disabledReason: unpriced ? (zh ? '未配置门诊价格' : 'Price unavailable') : undefined,
      }
      if (container.capColor === 'purple' || (col1.length < 5 && container.capColor !== 'yellow')) {
        col1.push(tile)
      } else {
        col2.push(tile)
      }
    }

    for (const entry of examEntries.slice(0, 6)) {
      const checked = adoptedExamById.has(entry.service.id)
      col3.push({
        id: entry.service.id,
        kind: 'examination',
        name: entry.service.name,
        code: entry.service.code,
        checked,
        priceFen: entry.service.outpatientBilling?.priceFen,
        disabled: !entry.available || (!checked && adoptedExam.length >= 8),
        disabledReason: !entry.available ? (zh ? '本院当前未开展' : 'Not currently available') : undefined,
      })
    }

    for (const entry of imagingEntries.slice(0, 6)) {
      const checked = adoptedImagingById.has(entry.service.id)
      col3.push({
        id: entry.service.id,
        kind: 'imaging',
        name: entry.service.name,
        code: entry.service.code,
        checked,
        priceFen: entry.service.outpatientBilling?.priceFen,
        disabled: !entry.available || (!checked && adoptedImaging.length >= 8),
        disabledReason: !entry.available ? (zh ? '本院当前未开展' : 'Not currently available') : undefined,
      })
    }

    const groups: InvestigationMatrixGroup[] = []
    if (col1.length > 0) groups.push({ id: 'matrix-lab-1', title: zh ? '全血 / 常规与急查检验' : 'Whole blood & urgent labs', items: col1 })
    if (col2.length > 0) groups.push({ id: 'matrix-lab-2', title: zh ? '血清生化与专项检验' : 'Serum & chemistry labs', items: col2 })
    if (col3.length > 0) groups.push({ id: 'matrix-exam-img', title: zh ? '功能检查与放射检查' : 'Functional exam & Radiology', items: col3 })
    return groups
  }, [adoptedExam.length, adoptedExamById, adoptedImaging.length, adoptedImagingById, adoptedLab.length, adoptedLabById, examEntries, imagingEntries, matrixLabItems, zh])

  const handleToggleMatrixItem = (tile: InvestigationMatrixItem) => {
    if (readOnly || mutationPending) return
    if (tile.kind === 'laboratory') {
      const existing = adoptedLabById.get(tile.id)
      if (existing !== undefined) {
        void removeRow('laboratory', existing.rowId)
        return
      }
      const svc = matrixLabItems.find(item => item.id === tile.id) ?? labReferenceItems.find(item => item.id === tile.id)
      if (svc === undefined || svc.outpatientBilling === undefined) return
      void upsertLab(svc.id, svc.allowedIndicationCodes[0] ?? 'clinical-evaluation', {
        allowedIndicationCodes: svc.allowedIndicationCodes,
        code: svc.referenceConcept.code,
        display: (zh ? svc.nameZh : svc.nameEn) ?? svc.nameZh,
        outpatientBilling: svc.outpatientBilling,
        specimen: svc.specimen,
        specimenContainer: svc.specimenContainer,
        tatMinutes: svc.tatMinutes,
      })
      return
    }
    if (tile.kind === 'examination') {
      const existing = adoptedExamById.get(tile.id)
      if (existing !== undefined) {
        void removeRow('examination', existing.rowId)
        return
      }
      void upsertService('examination', tile.id, defaultIndication)
      return
    }
    const existing = adoptedImagingById.get(tile.id)
    if (existing !== undefined) {
      void removeRow('imaging', existing.rowId)
      return
    }
    void upsertService('imaging', tile.id, defaultIndication)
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
    for (const item of matrixLabItems) {
      if (chips.length >= 4) break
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
    }
    for (const entry of examEntries) {
      if (chips.length >= 6) break
      if (!entry.available || excludedQuickExamIds.has(entry.service.id)) continue
      chips.push({
        id: `exam:${entry.service.id}`,
        label: entry.service.name,
        disabled: adoptedExam.length >= 8,
      })
    }
    for (const entry of imagingEntries) {
      if (chips.length >= 8) break
      if (!entry.available || excludedQuickImagingIds.has(entry.service.id)) continue
      chips.push({
        id: `img:${entry.service.id}`,
        label: entry.service.name,
        disabled: adoptedImaging.length >= 8,
      })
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
          title: svc?.name ?? parsed.serviceId,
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
          title: svc?.name ?? parsed.serviceId,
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
      const title = svc?.name ?? item.serviceId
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
      const title = svc?.name ?? item.serviceId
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

  // Unified issued requests across Lab / Exam / Imaging.
  const labRequestName = (request: LaboratoryRequest) => {
    const item = catalogById.get(request.catalogItemId)
    return (zh ? item?.nameZh : item?.nameEn)
      ?? (zh ? request.laboratoryService?.nameZh : request.laboratoryService?.nameEn)
      ?? request.referenceConcept?.display ?? request.catalogItemId
  }

  const issuedEntries: UnifiedIssuedEntry[] = [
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
  ]

  const activeIssued = issuedEntries.find(entry => entry.key === selectedIssuedKey) ?? issuedEntries[0]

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
      placeholder={zh ? '输入检验、功能检查或放射名称/拼音/编码，回车跨类直加（按 / 聚焦）…' : 'Search lab, exam, or imaging item, Enter to add (press / to focus)…'}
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

  const entry = readOnly ? null : (
    <div className="flex min-w-0 flex-col gap-2.5">
      <OrderSetSelectorBar
        collapsible
        disabled={readOnly || mutationPending}
        itemKinds={['laboratory', 'examination']}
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
        footerEntries={footerEntries}
        headerExtra={!readOnly && !pathologyDisabled && onOpenPathology !== undefined ? (
          <Button
            className="h-7 gap-1.5 text-xs"
            onClick={onOpenPathology}
            size="xs"
            type="button"
            variant="outline"
          >
            <MicroscopeIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '病理会诊' : 'Pathology'}</span>
          </Button>
        ) : undefined}
        incompleteDrafts={incompletePairs.map(pair => pair.draft)}
        locale={locale}
        matrixOpen={matrixOpen}
        matrixToggleAvailable={matrixGroups.length > 0}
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
        onToggleMatrix={() => setMatrixOpen(current => !current)}
        onUndoTurn={turnId => { controller?.dismissMutation.mutate({ mode: 'turn', turnId }) }}
        pending={mutationPending}
        quickItems={quickStripItems}
        readOnly={readOnly}
        sectionDraftToolbarProps={{
          adoptAllLabel: eligiblePairs.every(pair => pair.draft.kind === 'list-add') ? (zh ? '全部加入' : 'Add all') : (zh ? '全部采纳' : 'Adopt all'),
          hasNonStaleDrafts: eligiblePairs.length > 0,
          latestTurnId,
          unadoptedCount: eligiblePairs.length,
        }}
      />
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
    <InvestigationRequestWorkspace
      entry={entry}
      locale={locale}
      onSelectRequest={(key) => {
        setSelectedIssuedKey(key)
        const entry = issuedEntries.find(item => item.key === key)
        if (entry !== undefined) onSelectRequest?.(entry.kind, entry.request.id)
      }}
      pending={pending}
      requests={issuedEntries.map(entry => ({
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
            <LaboratoryRequestReport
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
      ) : (
        <div aria-label={zh ? '放射申请详情' : 'Imaging request details'} role="region">
          <ImagingRequestList
            actionContext={actionContext}
            actions={imagingActions}
            active={active}
            locale={locale}
            readOnly={propReadOnly}
            requests={[activeIssued.request]}
            selectedReportId={selectedReportId}
          />
        </div>
      )}
    </InvestigationRequestWorkspace>
  )
}
