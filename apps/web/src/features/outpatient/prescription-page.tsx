import {
  ListRowFieldDrafts,
  batchDraftIds,
  rowFillDrafts,
  useReferenceMedicationProducts,
} from '../clinical-proposal/index.ts'
import {
  prescriptionGroupItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetSignPreviewResult,
  type ClinicianFieldEditOperation,
  type EditGroupInput,
  type PrescriptionGroupItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import {
  prescriptionDiagnosisNotAllowedDetailsSchema,
  type ClinicalCatalog,
  type DoctorCaseDetail,
  type PrescriptionDraftItem,
} from '@clinmesh/contracts/his'
import { medicationRouteSchema, type MedicationRoute } from '@clinmesh/contracts/medication-safety'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import type { ReferenceMedicationCatalogItem, ReferenceMedicationProduct } from '@clinmesh/contracts/reference-data'
import {
  MAX_PRESCRIPTION_DRAFT_ITEMS,
  formatMedicationFrequency,
  formatMedicationRoute,
  isActiveOutpatientPrescription,
  medicationCombinationConflict,
  medicationMaxVisitQuantity,
  splitOutpatientPrescriptionItems,
} from '@clinmesh/core/medication-safety'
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
  AlertDialogTrigger,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowDownWideNarrowIcon,
  ArrowUpNarrowWideIcon,
  CheckIcon,
  CircleAlertIcon,
  PillIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import {
  getWorkspaceErrorMessage,
  getWorkspaceErrorTitle,
} from '../../shell/workspace-error.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  ClinicalFieldIssueList,
  CommittedRowRemoval,
  InlineDraftFieldWrapper,
  InlineDraftListRow,
  SectionDraftToolbar,
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  filterSafeAgentDrafts,
  findOpenDraftGroup,
  formatPrescriptionSplitSummary,
  latestTurnIdInGroup,
  rejectedStaleDraftId,
  resolveListRowDisplayDrafts,
  resolveScalarFieldDraftState,
  type ClinicalChangesetController,
} from '../clinical-proposal/index.ts'
import {
  MedicationInsertTriggerButton,
  MedicationPackageInsertSheet,
  OrderSetFeedbackBanner,
  OrderSetQuickChips,
  OrderSetRiskNotes,
  formatMedicationSpec,
  medicationPackageSummary,
  orderSetExcludedIds,
  useOrderSetApplier,
  useOrderSetRisks,
  type MedicationPackageInsertTarget,
} from '../pharmacy/index.ts'
import {
  localMedicationInsertTarget,
  referenceProductInsertTarget,
  resolveMedicationDisplayMeta,
  type MedicationCatalogSelection,
  type MedicationComposerFields,
  type ReferenceCatalogSearches,
} from './catalog-picker-dialogs.tsx'
import { useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import {
  InlineCatalogAddRow,
  InlineOrderEstimatedTotal,
  InlineOrderGridFrame,
  InlineOrderGridQuickStrip,
  type InlineCatalogOption,
  type InlineCatalogTopAction,
  type InlineQuickChipItem,
} from './inline-order-grid.tsx'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import { OutpatientSuggestionRow } from './outpatient-suggestion-row.tsx'
import { PrescriptionHistory } from './prescription-history.tsx'
import {
  InlinePrescriptionCourseCell,
  InlinePrescriptionDoseCell,
  InlinePrescriptionFrequencyCell,
  InlinePrescriptionInstructionsCell,
  InlinePrescriptionQuantityCell,
  InlinePrescriptionRouteCell,
  InlineReferencePackageCell,
} from './prescription-inline-cells.tsx'
import {
  computePrescriptionRegimenQuantity,
  parsePrescriptionShorthand,
} from './prescription-shorthand.ts'

function ErrorAlert({ message, title }: { message: string; title: string }): React.JSX.Element {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

export interface PrescriptionPageActions {
  withdrawNoMedication?: {
    error: Error | null
    onSubmit: (conclusionId: string) => void
    pending: boolean
  }
  confirmNoMedication: {
    error: Error | null
    onSubmit: () => void
    pending: boolean
  }
  deleteDraft: {
    data: { caseId: string; draftVersion: number } | undefined
    error: Error | null
    onSubmit: () => void
    pending: boolean
  }
  issue: {
    error: Error | null
    onSubmit: (clinicalOverride?: ClinicalOverrideInput) => void
    pending: boolean
  }
  saveDraft: {
    error: Error | null
    onSubmit: (items: PrescriptionDraftItem[]) => void
    pending: boolean
    savedRevision: string | undefined
    success: boolean
  }
  withdraw: {
    error: Error | null
    onSubmit: (prescriptionId: string) => void
    pending: boolean
    pendingPrescriptionId?: string | undefined
  }
}

type PrescriptionClinicalCatalog = Extract<
  ClinicalCatalog,
  { prescriptionConclusionSupported: true }
>
type PrescriptionMedicationCatalogItem = PrescriptionClinicalCatalog['medications'][number]

function comparePrescriptionsChronologically(
  left: { readonly authoredAt: string; readonly batchSequence?: number | undefined; readonly number: string; readonly id: string },
  right: { readonly authoredAt: string; readonly batchSequence?: number | undefined; readonly number: string; readonly id: string },
): number {
  const leftTime = Date.parse(left.authoredAt)
  const rightTime = Date.parse(right.authoredAt)
  const timeDelta = (Number.isNaN(leftTime) ? 0 : leftTime) - (Number.isNaN(rightTime) ? 0 : rightTime)
  if (timeDelta !== 0) return timeDelta
  const seqDelta = (left.batchSequence ?? Number.MAX_SAFE_INTEGER) - (right.batchSequence ?? Number.MAX_SAFE_INTEGER)
  if (seqDelta !== 0) return seqDelta
  const numberDelta = left.number.localeCompare(right.number)
  return numberDelta !== 0 ? numberDelta : left.id.localeCompare(right.id)
}

function parseAdoptedPrescriptionItems(rawItems: unknown): PrescriptionGroupItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: PrescriptionGroupItem[] = []
  for (const raw of rawItems) {
    const parsed = prescriptionGroupItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items
}

function parseAgentPrescriptionItem(draft: ChangesetAgentDraftEntry): PrescriptionGroupItem | undefined {
  if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return undefined
  const rec = draft.value as Record<string, unknown>
  const rowId = typeof rec.rowId === 'string' && rec.rowId.trim().length > 0
    ? rec.rowId.trim()
    : draft.rowId ?? buildSafeChangesetRowId('rx-agent', draft.draftId)
  const parsed = prescriptionGroupItemSchema.safeParse({ ...rec, rowId })
  return parsed.success ? parsed.data : undefined
}

function referenceProductGroupKey(product: ReferenceMedicationProduct): string {
  return `${product.genericName}|${product.manufacturer}|${product.dosageForm}|${product.strength}`
}

export function PrescriptionPage(props: Parameters<typeof PrescriptionPageContent>[0]) {
  return <PrescriptionPageContent key={props.detail.caseId} {...props} />
}

function PrescriptionPageContent({
  actions,
  allowWithdrawal,
  catalog,
  changesetController: propChangesetController,
  detail,
  elementId,
  locale,
  messages,
  onReviseRecord,
  orderGate,
  previewResult: propPreviewResult,
  readOnly: propReadOnly,
  recommendationScope,
  referenceSearch,
}: {
  actions: PrescriptionPageActions
  allowWithdrawal: boolean
  catalog: PrescriptionClinicalCatalog['medications']
  changesetController?: ClinicalChangesetController | undefined
  detail: DoctorCaseDetail
  elementId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onReviseRecord?: ((summaryLine: string) => void) | undefined
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  readOnly: boolean
  recommendationRevision?: string
  recommendationScope?: string
  referenceSearch: ReferenceCatalogSearches['medications']
}): React.JSX.Element {
  const primary = detail.diagnosis?.confirmation?.entries.find(entry => entry.role === 'primary')
  const needsConfirmation = primary !== undefined && primary.verificationStatus !== 'refuted' && primary.verificationStatus !== 'confirmed'
  const zh = locale === 'zh-CN'
  const dismissDraftItem = useDoctorDraftItemEdit()
  const changesetContext = useOutpatientChangeset()
  const controller = propChangesetController ?? changesetContext?.controller
  const previewResult = propPreviewResult ?? changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)
  const readOnly = propReadOnly || !clinicalProposalEnabled || controller === undefined

  const canNavigateToRecordRevision = !readOnly
    && (detail.clinicalDocument?.signed.length ?? 0) > 0
    && onReviseRecord !== undefined

  const withdrawNone = actions.withdrawNoMedication
  const state = detail.medicationConclusion
  const activePrescriptions = (state?.prescriptions ?? [])
    .filter(isActiveOutpatientPrescription)
    .toSorted(comparePrescriptionsChronologically)
  const fallbackPrescription = state?.prescriptions?.[0] ?? state?.prescriptionHistory?.[0]
  const displayedPrescriptions = activePrescriptions.length > 0
    ? activePrescriptions
    : fallbackPrescription !== undefined
      ? [fallbackPrescription]
      : []
  const noMedicationConclusion = state?.noMedication
  const hasActivePrescription = activePrescriptions.length > 0
  const risks = useOrderSetRisks({ caseId: detail.caseId, scope: 'outpatient' }, recommendationScope)

  const rxGroup = findOpenDraftGroup(controller?.changeset, 'prescription-sheet')
  const noMedGroup = findOpenDraftGroup(controller?.changeset, 'medication-conclusion')
  const rxPreviewGroup = rxGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === rxGroup.groupId)
  const noMedPreviewGroup = noMedGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === noMedGroup.groupId)

  const adoptedItems = useMemo(() => parseAdoptedPrescriptionItems(rxGroup?.payload.items), [rxGroup?.payload.items])
  const safeRxDrafts = useMemo(
    () => resolveListRowDisplayDrafts(rxGroup),
    [rxGroup],
  )
  const safeNoMedDrafts = useMemo(
    () => (noMedGroup === undefined ? [] : filterSafeAgentDrafts('medication-conclusion', noMedGroup.agentDrafts)),
    [noMedGroup],
  )
  const rxUnadoptedCount = countSafeUnadoptedDraftsInGroup(rxGroup)
  const noMedUnadoptedCount = countSafeUnadoptedDraftsInGroup(noMedGroup)

  const decisionDrafts = safeNoMedDrafts.filter(draft => draft.fieldPath === 'medicationConclusion.decision' && draft.value === 'no-medication')
  const [modeOverride, setModeOverride] = useState<'prescription' | 'no-medication' | null>(null)
  const mode: 'prescription' | 'no-medication' = noMedicationConclusion !== undefined
    ? 'no-medication'
    : hasActivePrescription
      ? 'prescription'
      : noMedGroup?.payload.decision === 'no-medication' || typeof noMedGroup?.payload.reason === 'string' || (decisionDrafts.length === 0 && safeNoMedDrafts.length > 0)
        ? 'no-medication'
        : rxGroup !== undefined
          ? 'prescription'
          : (modeOverride ?? 'prescription')

  const [localNoMedReason, setLocalNoMedReason] = useState<string | undefined>(undefined)
  const noMedEditRef = useRef<{ value: string; revision: number; sequence: number; adoptedFromDraftId?: string | undefined; confirmStale?: true | undefined } | undefined>(undefined)
  const noMedSequenceRef = useRef(0)
  const noMedSaveFailedRef = useRef(false)
  const noMedInFlightRef = useRef<{ sequence: number; promise: Promise<boolean> } | undefined>(undefined)
  const noMedReasonTimerRef = useRef<number | undefined>(undefined)
  const [editError, setEditError] = useState<Error | null>(null)
  const [pageInsertTarget, setPageInsertTarget] = useState<MedicationPackageInsertTarget | null>(null)
  const [deleteDraftOpen, setDeleteDraftOpen] = useState(false)
  const recordListRef = useRef<HTMLElement>(null)

  const referenceProductCache = useRef<Map<string, ReferenceMedicationCatalogItem>>(new Map())
  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const knownReferenceProducts = new Map(referenceProductCache.current)
  for (const product of referenceSearch.data?.items ?? []) knownReferenceProducts.set(product.id, product)
  const referenceIds = [...adoptedItems.map(item => item.catalogItemId), ...safeRxDrafts.flatMap((draft) => {
    const item = parseAgentPrescriptionItem(draft)
    return item === undefined ? [] : [item.catalogItemId]
  })].filter(id => !catalogById.has(id))
  const resolvedReferences = useReferenceMedicationProducts(referenceIds, knownReferenceProducts)

  const [catalogSource, setCatalogSource] = useState<'local' | 'reference'>('local')
  const [additionalDraftRequested, setAdditionalDraftRequested] = useState(false)
  const [prescriptionSortOrder, setPrescriptionSortOrder] = useState<'asc' | 'desc'>('asc')
  const [searchInput, setSearchInput] = useState('')
  const [searchPage, setSearchPage] = useState(1)
  const [searchOpen, setSearchOpen] = useState(false)
  const [lastRefQuery, setLastRefQuery] = useState<string | null>(null)
  const [manualQuantityRows, setManualQuantityRows] = useState<ReadonlySet<string>>(() => new Set())

  const prevActiveRxCountRef = useRef(activePrescriptions.length)
  useEffect(() => {
    if (activePrescriptions.length > prevActiveRxCountRef.current && adoptedItems.length === 0 && rxGroup === undefined) {
      setAdditionalDraftRequested(false)
    }
    prevActiveRxCountRef.current = activePrescriptions.length
  }, [activePrescriptions.length, adoptedItems.length, rxGroup])

  const draftSplitPreview = useMemo(() => {
    if (adoptedItems.length === 0) return undefined
    const buckets = splitOutpatientPrescriptionItems(
      adoptedItems.map(item => ({
        ...item,
        external: !catalogById.has(item.catalogItemId),
      })),
    )
    if (buckets.length === 0) return undefined
    return {
      totalItemCount: adoptedItems.length,
      prescriptionCount: buckets.length,
      localPrescriptionCount: buckets.filter(bucket => bucket.category === 'western-or-patent').length,
      externalPrescriptionCount: buckets.filter(bucket => bucket.category === 'external').length,
      buckets: buckets.map(bucket => ({
        category: bucket.category,
        batchSequence: bucket.batchSequence,
        batchTotal: bucket.batchTotal,
        itemCount: bucket.items.length,
        rowIds: bucket.items.map(item => item.rowId),
        catalogItemIds: bucket.items.map(item => item.catalogItemId),
      })),
    }
  }, [adoptedItems, catalogById])

  const activeMedicationById = useMemo(() => {
    const map = new Map<string, { totalQuantity: number; prescriptionCount: number; unit: string }>()
    for (const rx of activePrescriptions) {
      const seenInRx = new Set<string>()
      for (const item of rx.items) {
        const fallbackUnit = catalogById.get(item.catalogItemId)?.unit
          ?? (rx.category === 'external' ? (zh ? '盒' : 'box') : '')
        const existing = map.get(item.catalogItemId)
        if (existing !== undefined) {
          existing.totalQuantity += item.quantity
          if (!seenInRx.has(item.catalogItemId)) {
            existing.prescriptionCount += 1
          }
        } else {
          map.set(item.catalogItemId, {
            totalQuantity: item.quantity,
            prescriptionCount: 1,
            unit: fallbackUnit,
          })
        }
        seenInRx.add(item.catalogItemId)
      }
    }
    return map
  }, [activePrescriptions, catalogById, zh])

  const activeLocalMedications = useMemo(() => (
    [...activeMedicationById.keys()]
      .map(id => catalogById.get(id))
      .filter((med): med is PrescriptionMedicationCatalogItem => med !== undefined)
  ), [activeMedicationById, catalogById])

  const refSearchFnRef = useRef(referenceSearch.onSearch)
  refSearchFnRef.current = referenceSearch.onSearch

  // Fetch national reference medications only when the doctor switches to national reference catalog.
  useEffect(() => {
    if (readOnly || catalogSource !== 'reference') return
    const trimmed = searchInput.trim()
    if (lastRefQuery === trimmed) return
    const delay = lastRefQuery === null ? 0 : 250
    const timer = window.setTimeout(() => {
      setLastRefQuery(trimmed)
      setSearchPage(1)
      refSearchFnRef.current(trimmed, 1)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [catalogSource, lastRefQuery, readOnly, searchInput])

  // Trigger reference search on open if not yet queried for this query.
  useEffect(() => {
    if (!searchOpen || readOnly || catalogSource !== 'reference') return
    if (lastRefQuery === null) {
      const trimmed = searchInput.trim()
      setLastRefQuery(trimmed)
      setSearchPage(1)
      refSearchFnRef.current(trimmed, 1)
    }
  }, [catalogSource, lastRefQuery, readOnly, searchInput, searchOpen])

  useEffect(() => () => {
    if (noMedReasonTimerRef.current !== undefined) {
      window.clearTimeout(noMedReasonTimerRef.current)
      noMedReasonTimerRef.current = undefined
    }
  }, [])

  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const reason = noMedEditRef.current
  const reviewReason = reason?.adoptedFromDraftId !== undefined && reason.value.trim() !== ''
    && reason.adoptedFromDraftId === rejectedStaleDraftId(editError)

  const showAdditionalPrescriptionDraft = !hasActivePrescription
    || additionalDraftRequested
    || rxGroup !== undefined
    || adoptedItems.length > 0
    || safeRxDrafts.length > 0

  const canEditDraft = !readOnly && noMedicationConclusion === undefined
    && mode === 'prescription' && showAdditionalPrescriptionDraft

  const lookupReferenceProduct = (catalogItemId: string): ReferenceMedicationCatalogItem | undefined => (
    resolvedReferences.products.get(catalogItemId)
    ?? referenceProductCache.current.get(catalogItemId)
    ?? referenceSearch.data?.items.find(item => item.id === catalogItemId)
  )

  const insertTargetFor = (catalogItemId: string, refProduct?: ReferenceMedicationProduct): MedicationPackageInsertTarget => {
    const product = refProduct ?? lookupReferenceProduct(catalogItemId)
    if (product !== undefined) return referenceProductInsertTarget(product)
    const entry = catalogById.get(catalogItemId)
    return entry !== undefined ? localMedicationInsertTarget(entry, locale) : { title: catalogItemId }
  }

  const canCombineWithCurrentItems = useCallback((
    candidate: PrescriptionMedicationCatalogItem,
    ignoredRowId?: string,
    list: readonly PrescriptionGroupItem[] = adoptedItems,
  ) => {
    const conflictsWithCatalogItem = (selected: PrescriptionMedicationCatalogItem) => (
      selected.safety && candidate.safety
        ? medicationCombinationConflict(selected.safety.pharmacologyClasses, candidate.safety.pharmacologyClasses)
        : !selected.allowedCombinationIds.includes(candidate.id)
          || !candidate.allowedCombinationIds.includes(selected.id)
    )
    const draftOk = list.every((item) => {
      if (item.rowId === ignoredRowId || item.catalogItemId === candidate.id) return true
      const selected = catalogById.get(item.catalogItemId)
      if (selected === undefined) return true
      return !conflictsWithCatalogItem(selected)
    })
    if (!draftOk) return false
    return activeLocalMedications.every(activeMed => (
      activeMed.id === candidate.id || !conflictsWithCatalogItem(activeMed)
    ))
  }, [activeLocalMedications, adoptedItems, catalogById])

  const runEdits = useCallback(async (edits: readonly EditGroupInput[], options?: { automatic?: boolean; expectedRev?: number }): Promise<boolean> => {
    if (controller === undefined || readOnly) return false
    setEditError(null)
    try {
      await controller.enqueueEdit(edits, options)
      return true
    } catch (error) {
      setEditError(error instanceof Error ? error : new Error(messages.serviceErrorDescription))
      return false
    }
  }, [controller, messages.serviceErrorDescription, readOnly])

  const switchMode = async (nextMode: 'prescription' | 'no-medication') => {
    if (readOnly || mutationPending) return
    if (nextMode === 'no-medication' && hasActivePrescription) return
    setModeOverride(nextMode)
    if (nextMode === 'no-medication') {
      const edits: EditGroupInput[] = []
      if (rxGroup !== undefined) {
        edits.push({ groupKind: 'prescription-sheet', action: 'discard-group' })
      }
      edits.push({
        groupKind: 'medication-conclusion',
        action: 'patch',
        operations: [
          { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
        ],
      })
      await runEdits(edits)
    } else if (noMedGroup !== undefined) {
      if (await runEdits([{ groupKind: 'medication-conclusion', action: 'discard-group' }])) {
        setLocalNoMedReason(undefined)
        noMedEditRef.current = undefined
        noMedSaveFailedRef.current = false
      }
    }
  }

  const flushNoMedReason = useCallback(async (value: string, adoptedFromDraftId?: string, confirmRetry = false, confirmStale?: true): Promise<boolean> => {
    if (noMedSaveFailedRef.current && !confirmRetry) return false
    if (noMedReasonTimerRef.current !== undefined) {
      window.clearTimeout(noMedReasonTimerRef.current)
      noMedReasonTimerRef.current = undefined
    }
    let entry = noMedEditRef.current
    if (entry === undefined || entry.value !== value || adoptedFromDraftId !== undefined && (entry.adoptedFromDraftId !== adoptedFromDraftId || entry.confirmStale !== confirmStale)) {
      entry = { value, revision: controller?.changeset?.rev ?? 0, sequence: ++noMedSequenceRef.current, adoptedFromDraftId, confirmStale }
      noMedEditRef.current = entry
      setLocalNoMedReason(value)
    }
    const snapshot = entry
    if (!confirmRetry && noMedInFlightRef.current?.sequence === snapshot.sequence) return noMedInFlightRef.current.promise
    const trimmed = value.trim()
    const operations: ClinicianFieldEditOperation[] = [
      { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
      trimmed.length === 0
        ? { kind: 'clear', fieldPath: 'medicationConclusion.reason' }
        : {
            kind: 'set',
            fieldPath: 'medicationConclusion.reason',
            value: trimmed,
            ...(snapshot.confirmStale ? { confirmStale: true } : {}),
            ...(snapshot.adoptedFromDraftId === undefined ? {} : { adoptedFromDraftId: snapshot.adoptedFromDraftId }),
          },
    ]
    const edits: EditGroupInput[] = []
    if (rxGroup !== undefined) {
      edits.push({ groupKind: 'prescription-sheet', action: 'discard-group' })
    }
    edits.push({ groupKind: 'medication-conclusion', ...(noMedGroup ? { groupId: noMedGroup.groupId } : {}), action: 'patch', operations })
    const promise = runEdits(edits, { automatic: !confirmRetry, expectedRev: confirmRetry ? controller?.changeset?.rev ?? 0 : snapshot.revision }).then((ok) => {
      if (!ok) noMedSaveFailedRef.current = true
      if (ok && noMedEditRef.current?.sequence === snapshot.sequence) {
        noMedSaveFailedRef.current = false
        noMedEditRef.current = undefined
        setLocalNoMedReason(undefined)
      }
      return ok
    })
    noMedInFlightRef.current = { sequence: snapshot.sequence, promise }
    return promise
  }, [controller, noMedGroup, runEdits, rxGroup])

  useEffect(() => {
    if (controller === undefined || readOnly) return
    return controller.registerBeforeSignFlush(async () => {
      const entry = noMedEditRef.current
      if (entry !== undefined && !await flushNoMedReason(entry.value)) throw new Error(zh ? '无需用药说明保存失败，请重试后签批。' : 'Save the medication rationale before signing.')
    })
  }, [controller, flushNoMedReason, readOnly, zh])

  const handleNoMedReasonChange = (nextValue: string, adoptedFromDraftId?: string) => {
    noMedEditRef.current = { value: nextValue, revision: noMedEditRef.current?.revision ?? controller?.changeset?.rev ?? 0, sequence: ++noMedSequenceRef.current, adoptedFromDraftId: adoptedFromDraftId ?? noMedEditRef.current?.adoptedFromDraftId }
    setLocalNoMedReason(nextValue)
    if (adoptedFromDraftId !== undefined) {
      void flushNoMedReason(nextValue, adoptedFromDraftId)
      return
    }
    if (noMedReasonTimerRef.current !== undefined) {
      window.clearTimeout(noMedReasonTimerRef.current)
    }
    noMedReasonTimerRef.current = window.setTimeout(() => {
      noMedReasonTimerRef.current = undefined
      void flushNoMedReason(nextValue)
    }, 250)
  }

  const buildMedicationValue = (
    rowId: string,
    catalogItemId: string,
    fields: MedicationComposerFields,
  ): Record<string, unknown> | null => {
    const parsedRoute = medicationRouteSchema.safeParse(fields.routeCode)
    if (!parsedRoute.success || fields.doseText.trim().length === 0 || fields.frequencyCode.trim().length === 0) {
      return null
    }
    const quantity = typeof fields.quantity === 'number' && Number.isFinite(fields.quantity) && fields.quantity > 0
      ? Math.round(fields.quantity)
      : 1
    const courseDays = typeof fields.courseDays === 'number' && Number.isFinite(fields.courseDays) && fields.courseDays > 0
      ? Math.min(30, Math.round(fields.courseDays))
      : undefined
    const instructions = fields.instructions?.trim()
    return {
      rowId,
      catalogItemId,
      doseText: fields.doseText.trim(),
      frequencyCode: fields.frequencyCode.trim(),
      routeCode: parsedRoute.data,
      quantity,
      ...(courseDays === undefined ? {} : { courseDays }),
      ...(instructions && instructions.length > 0 ? { instructions } : {}),
    }
  }

  const addingMedication = useRef(false)
  const upsertMedication = async (
    selection: MedicationCatalogSelection,
    fields: MedicationComposerFields,
    editRowId?: string,
    expectedRev?: number,
  ): Promise<boolean> => {
    if (!canEditDraft || mutationPending) return false
    const catalogItemId = selection.kind === 'reference' ? selection.product.id : selection.medication.id
    if (selection.kind === 'reference') {
      referenceProductCache.current.set(selection.product.id, selection.product)
    }
    const others = editRowId === undefined
      ? adoptedItems
      : adoptedItems.filter(item => item.rowId !== editRowId)
    if (editRowId === undefined && adoptedItems.length >= MAX_PRESCRIPTION_DRAFT_ITEMS) return false
    if (others.some(item => item.catalogItemId === catalogItemId)) return false
    if (selection.kind === 'local' && !canCombineWithCurrentItems(selection.medication, editRowId)) return false

    const rowId = editRowId ?? buildSafeChangesetRowId('rx', catalogItemId)
    const value = buildMedicationValue(rowId, catalogItemId, fields)
    if (value === null) return false

    const edits: EditGroupInput[] = []
    if (noMedGroup !== undefined) {
      edits.push({ groupKind: 'medication-conclusion', action: 'discard-group' })
    }
    edits.push({
      groupKind: 'prescription-sheet',
      action: 'patch',
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId, value }],
    })
    if (addingMedication.current) return false
    addingMedication.current = true
    try {
      const saved = await runEdits(edits, expectedRev === undefined ? undefined : { expectedRev })
      if (saved) {
        dismissDraftItem(catalogItemId)
        if (editRowId === undefined) {
          // Newly added medications always start with auto-calculation enabled.
          setManualQuantityRows((prev) => {
            if (!prev.has(rowId)) return prev
            const next = new Set(prev)
            next.delete(rowId)
            return next
          })
        }
      }
      return saved
    } finally {
      addingMedication.current = false
    }
  }

  const updateRowFields = async (
    item: PrescriptionGroupItem,
    patch: Partial<{
      readonly catalogItemId: string
      readonly courseDays: number
      readonly doseText: string
      readonly frequencyCode: string
      readonly instructions: string | undefined
      readonly quantity: number
      readonly routeCode: MedicationRoute
    }>,
    options?: { readonly quantityMode?: 'manual' | 'reset-auto' | 'auto-if-not-manual' },
  ): Promise<boolean> => {
    const nextCatalogItemId = patch.catalogItemId ?? item.catalogItemId
    const localMed = catalogById.get(nextCatalogItemId)
    const refProd = localMed === undefined ? lookupReferenceProduct(nextCatalogItemId) : undefined
    const selection: MedicationCatalogSelection | undefined = localMed !== undefined
      ? { kind: 'local', medication: localMed }
      : refProd !== undefined
        ? { kind: 'reference', product: refProd }
        : undefined
    if (selection === undefined) return false

    const nextDose = patch.doseText ?? item.doseText
    const nextFreq = patch.frequencyCode ?? item.frequencyCode
    const nextRoute = patch.routeCode ?? item.routeCode
    const nextCourse = patch.courseDays ?? item.courseDays ?? 3
    const nextInstructions = 'instructions' in patch ? patch.instructions : item.instructions

    let nextQuantity = patch.quantity ?? item.quantity
    const qtyMode = options?.quantityMode ?? 'auto-if-not-manual'
    if (
      localMed !== undefined
      && qtyMode === 'auto-if-not-manual'
      && !manualQuantityRows.has(item.rowId)
      && (patch.doseText !== undefined || patch.frequencyCode !== undefined || patch.courseDays !== undefined)
    ) {
      nextQuantity = computePrescriptionRegimenQuantity(localMed, {
        doseText: nextDose,
        frequencyCode: nextFreq,
        courseDays: nextCourse,
      }) ?? localMed.defaultQuantity
    }

    const ok = await upsertMedication(
      selection,
      {
        courseDays: nextCourse,
        doseText: nextDose,
        frequencyCode: nextFreq,
        instructions: nextInstructions,
        quantity: nextQuantity,
        routeCode: nextRoute,
      },
      item.rowId,
      currentChangesetRev,
    )
    if (ok) {
      if (qtyMode === 'manual') {
        setManualQuantityRows(prev => new Set(prev).add(item.rowId))
      } else if (qtyMode === 'reset-auto') {
        setManualQuantityRows((prev) => {
          if (!prev.has(item.rowId)) return prev
          const next = new Set(prev)
          next.delete(item.rowId)
          return next
        })
      }
    }
    return ok
  }

  const updateRowInstructions = async (
    item: PrescriptionGroupItem,
    nextInstructions: string | undefined,
    options: { readonly expectedRev: number; readonly confirmRetry: boolean },
  ): Promise<{ readonly ok: boolean; readonly conflict?: boolean }> => {
    if (controller === undefined || readOnly || !canEditDraft) return { ok: false }
    const value = buildMedicationValue(item.rowId, item.catalogItemId, {
      courseDays: item.courseDays ?? null,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      instructions: nextInstructions,
      quantity: item.quantity,
      routeCode: item.routeCode,
    })
    if (value === null) return { ok: false }
    const edits: EditGroupInput[] = [
      {
        groupKind: 'prescription-sheet',
        ...(rxGroup ? { groupId: rxGroup.groupId } : {}),
        action: 'patch',
        operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: item.rowId, value }],
      },
    ]
    setEditError(null)
    try {
      await controller.enqueueEdit(edits, {
        expectedRev: options.expectedRev,
      })
      dismissDraftItem(item.catalogItemId)
      return { ok: true }
    } catch (error) {
      setEditError(error instanceof Error ? error : new Error(messages.serviceErrorDescription))
      return {
        ok: false,
        conflict: error instanceof ApiClientError && error.status === 409,
      }
    }
  }

  const addLocalMedicationWithDefaults = async (med: PrescriptionMedicationCatalogItem): Promise<boolean> => {
    const courseDays = med.defaultCourseDays
    const autoQty = computePrescriptionRegimenQuantity(med, {
      doseText: med.defaultDoseText,
      frequencyCode: med.defaultFrequencyCode,
      courseDays,
    })
    return upsertMedication(
      { kind: 'local', medication: med },
      {
        courseDays,
        doseText: med.defaultDoseText,
        frequencyCode: med.defaultFrequencyCode,
        quantity: autoQty ?? med.defaultQuantity,
        routeCode: med.defaultRouteCode,
      },
    )
  }

  const addReferenceProductWithDefaults = async (product: ReferenceMedicationCatalogItem): Promise<boolean> => {
    const defaultDose = product.strength?.trim() || (zh ? '1 次' : '1 dose')
    return upsertMedication(
      { kind: 'reference', product },
      {
        courseDays: 3,
        doseText: defaultDose,
        frequencyCode: 'QD',
        quantity: 1,
        routeCode: product.defaultRouteCode,
      },
    )
  }

  const removingLast = useRef(false)
  const removeMedicationRow = (rowId: string) => {
    if (!canEditDraft || mutationPending) return
    const remaining = adoptedItems.filter(item => item.rowId !== rowId)
    if (remaining.length === 0 && rxUnadoptedCount === 0) {
      if (removingLast.current || !rxGroup) return
      removingLast.current = true
      void runEdits(
        [{ groupKind: 'prescription-sheet', groupId: rxGroup.groupId, action: 'discard-group' }],
        { expectedRev: controller?.changeset?.rev ?? 0 },
      ).finally(() => { removingLast.current = false })
      return
    }
    void runEdits([
      {
        groupKind: 'prescription-sheet',
        action: 'patch',
        operations: [{ kind: 'delete-row', fieldPath: 'prescription.items', rowId }],
      },
    ])
  }

  const handleApplyOrderSet = (draft: OrderSetDraft) => {
    risks.setTemplateId(draft.template.id)
    if (!canEditDraft || mutationPending) {
      return { addedCount: 0, reviewCount: 0 }
    }
    const excluded = orderSetExcludedIds(draft, 'medication')
    const reviewIds = new Set(draft.items.flatMap(entry => entry.kind === 'medication' && entry.disposition === 'needs-review' && entry.matchedCatalogId !== null ? [entry.matchedCatalogId] : []))
    const operations: ClinicianFieldEditOperation[] = []
    const working: PrescriptionGroupItem[] = []
    let removedCount = 0
    for (const item of adoptedItems) {
      if (excluded.has(item.catalogItemId) || reviewIds.has(item.catalogItemId)) {
        operations.push({ kind: 'delete-row', fieldPath: 'prescription.items', rowId: item.rowId })
        removedCount += 1
      } else {
        working.push(item)
      }
    }

    let addedCount = 0
    let reviewCount = 0
    let refillAddedCount = 0
    let alreadyInDraftCount = 0
    let overVisitLimitSkippedCount = 0
    let conflictSkippedCount = 0
    let capacitySkippedCount = 0
    for (const entry of draft.items) {
      const candidate = entry.candidate
      if (candidate?.kind !== 'medication' || !candidate.outpatient) continue
      if (entry.disposition === 'needs-review') {
        reviewCount += 1
        continue
      }
      if (working.some(item => item.catalogItemId === candidate.catalogItemId)) {
        alreadyInDraftCount += 1
        continue
      }
      if (working.length >= MAX_PRESCRIPTION_DRAFT_ITEMS) {
        capacitySkippedCount += 1
        continue
      }
      const catalogItem = catalogById.get(candidate.catalogItemId)
      if (catalogItem && !canCombineWithCurrentItems(catalogItem, undefined, working)) {
        conflictSkippedCount += 1
        continue
      }
      const activeUsage = activeMedicationById.get(candidate.catalogItemId)
      if (activeUsage !== undefined) {
        const visitMax = catalogItem !== undefined
          ? medicationMaxVisitQuantity(catalogItem, candidate.outpatient.courseDays, candidate.frequencyCode)
          : 1000
        if (visitMax !== undefined && activeUsage.totalQuantity + candidate.outpatient.quantity > visitMax) {
          overVisitLimitSkippedCount += 1
          continue
        }
      }
      const rowId = buildSafeChangesetRowId('rx', candidate.catalogItemId)
      const nextItem: PrescriptionGroupItem = {
        rowId,
        catalogItemId: candidate.catalogItemId,
        doseText: candidate.doseText,
        frequencyCode: candidate.frequencyCode,
        routeCode: candidate.routeCode as MedicationRoute,
        quantity: candidate.outpatient.quantity,
        courseDays: candidate.outpatient.courseDays,
        ...(candidate.instructionsZh ? { instructions: candidate.instructionsZh } : {}),
      }
      working.push(nextItem)
      operations.push({
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId,
        value: nextItem,
      })
      addedCount += 1
      if (activeUsage !== undefined) {
        refillAddedCount += 1
      }
    }

    if (operations.length > 0) {
      const edits: EditGroupInput[] = []
      if (noMedGroup !== undefined) {
        edits.push({ groupKind: 'medication-conclusion', action: 'discard-group' })
      }
      if (working.length === 0 && rxUnadoptedCount === 0) {
        edits.push({ groupKind: 'prescription-sheet', action: 'discard-group' })
      } else {
        edits.push({ groupKind: 'prescription-sheet', action: 'patch', operations })
      }
      void runEdits(edits)
    }

    const extraParts: string[] = []
    if (refillAddedCount > 0) {
      extraParts.push(zh
        ? `其中 ${refillAddedCount} 项本诊已开（可删去无需补开的药品）`
        : `${refillAddedCount} already prescribed this visit (remove any unneeded refills)`)
    }
    if (overVisitLimitSkippedCount > 0) {
      extraParts.push(zh
        ? `超同诊累计上限跳过 ${overVisitLimitSkippedCount} 项`
        : `${overVisitLimitSkippedCount} skipped (exceeds visit limit)`)
    }
    if (conflictSkippedCount > 0) {
      extraParts.push(zh
        ? `联用互斥跳过 ${conflictSkippedCount} 项`
        : `${conflictSkippedCount} skipped (interaction conflict)`)
    }
    if (alreadyInDraftCount > 0) {
      extraParts.push(zh
        ? `已在待开清单 ${alreadyInDraftCount} 项`
        : `${alreadyInDraftCount} already in draft`)
    }
    if (capacitySkippedCount > 0) {
      extraParts.push(zh
        ? `超单批上限跳过 ${capacitySkippedCount} 项`
        : `${capacitySkippedCount} skipped (draft limit)`)
    }
    const extraNote = extraParts.length > 0 ? extraParts.join(' · ') : undefined

    return {
      addedCount,
      ...(extraNote === undefined ? {} : { extraNote }),
      removedCount,
      reviewCount,
    }
  }

  const adoptedCatalogIds = useMemo(
    () => new Set(adoptedItems.map(item => item.catalogItemId)),
    [adoptedItems],
  )
  const excludedCatalogIds = adoptedCatalogIds
  const atCapacity = adoptedItems.length >= MAX_PRESCRIPTION_DRAFT_ITEMS

  // Group reference products by product identity so adopted rows can switch package variants inline.
  const referenceVariantsByKey = useMemo(() => {
    const map = new Map<string, ReferenceMedicationCatalogItem[]>()
    const seen = new Set<string>()
    for (const product of [...(referenceSearch.data?.items ?? []), ...resolvedReferences.products.values(), ...referenceProductCache.current.values()]) {
      if (seen.has(product.id)) continue
      seen.add(product.id)
      const key = referenceProductGroupKey(product)
      const list = map.get(key)
      if (list) list.push(product)
      else map.set(key, [product])
    }
    return map
  }, [referenceSearch.data?.items, resolvedReferences.products])

  // Natural-language shorthand preview action at top of InlineCatalogAddRow dropdown.
  const shorthandMatch = useMemo(() => (
    parsePrescriptionShorthand(searchInput, {
      activeSource: catalogSource,
      atCapacity,
      canCombineLocal: med => canCombineWithCurrentItems(med),
      excludedIds: excludedCatalogIds,
      localCatalog: catalog,
      locale,
      referenceProducts: referenceSearch.data?.items ?? [],
    })
  ), [atCapacity, canCombineWithCurrentItems, catalog, catalogSource, excludedCatalogIds, locale, referenceSearch.data?.items, searchInput])

  const shorthandTopAction: InlineCatalogTopAction | undefined = shorthandMatch === null ? undefined : {
    key: `shorthand:${shorthandMatch.selection.kind}:${shorthandMatch.selection.kind === 'local' ? shorthandMatch.selection.medication.id : shorthandMatch.selection.product.id}`,
    ariaLabel: zh ? `速记直入 ${shorthandMatch.displayName} ${shorthandMatch.summary}` : `Quick add ${shorthandMatch.displayName} ${shorthandMatch.summary}`,
    content: (
      <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <ZapIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
          <span className="font-semibold text-info">{zh ? '速记直入' : 'Quick add'}</span>
          <span className="truncate font-medium">{shorthandMatch.displayName}</span>
        </span>
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">{shorthandMatch.summary}</span>
      </span>
    ),
    onSelect: async () => upsertMedication(shorthandMatch.selection, shorthandMatch.fields),
  }

  // Build autocomplete options for either Hospital Pharmacy (local) or National Reference Catalog.
  const autocompleteOptions = useMemo<InlineCatalogOption<MedicationCatalogSelection>[]>(() => {
    const trimmed = searchInput.trim()
    if (catalogSource === 'local') {
      const filtered = trimmed === ''
        ? catalog
        : catalog.filter(item => matchesInlineCatalogQuery(trimmed, [
            item.nameZh,
            item.nameEn,
            item.strength,
            item.packageDescription,
            item.dosageForm,
            item.id,
          ]))
      return filtered.map((item) => {
        const display = zh ? item.nameZh : item.nameEn
        const alreadyAdded = adoptedCatalogIds.has(item.id)
        const activeInfo = activeMedicationById.get(item.id)
        const combinable = canCombineWithCurrentItems(item)
        const specText = formatMedicationSpec(item.strength ?? item.defaultDoseText, item.packageDescription)
        const priceText = item.priceFen === undefined ? undefined : formatFen(item.priceFen, locale)
        const disabledReason = alreadyAdded
          ? (zh ? '已添加' : 'Added')
          : !combinable
            ? (zh ? '与本诊次药品存在联用冲突' : 'Combination conflict with visit medications')
            : atCapacity
              ? (zh ? `已达 ${MAX_PRESCRIPTION_DRAFT_ITEMS} 味草稿上限` : `Max ${MAX_PRESCRIPTION_DRAFT_ITEMS} medications`)
              : undefined
        return {
          id: item.id,
          label: display,
          secondary: [specText, item.dosageForm].filter(Boolean).join(' · '),
          trailing: priceText ? (
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{priceText}</span>
          ) : undefined,
          badge: alreadyAdded
            ? { text: zh ? '已添加' : 'Added', variant: 'secondary' }
            : !combinable
              ? { text: zh ? '联用冲突' : 'Conflict', variant: 'warning' }
              : activeInfo !== undefined
                ? {
                    text: zh
                      ? `本诊已开 ${activeInfo.totalQuantity}${activeInfo.unit}`
                      : `Active: ${activeInfo.totalQuantity}${activeInfo.unit ? ` ${activeInfo.unit}` : ''}`,
                    variant: 'warning',
                  }
                : undefined,
          disabled: Boolean(disabledReason),
          disabledReason: !alreadyAdded && combinable ? disabledReason : undefined,
          item: { kind: 'local', medication: item },
        }
      })
    }

    const remoteItems = referenceSearch.data?.items ?? []
    return remoteItems.map((product) => {
      const alreadyAdded = adoptedCatalogIds.has(product.id)
      const activeInfo = activeMedicationById.get(product.id)
      const pkgSummary = medicationPackageSummary(product.packageDescription)
      const disabledReason = alreadyAdded
        ? (zh ? '已添加' : 'Added')
        : atCapacity
          ? (zh ? `已达 ${MAX_PRESCRIPTION_DRAFT_ITEMS} 味草稿上限` : `Max ${MAX_PRESCRIPTION_DRAFT_ITEMS} medications`)
          : undefined
      return {
        id: product.id,
        label: product.genericName,
        code: [product.strength, pkgSummary].filter(Boolean).join(' · '),
        secondary: [product.manufacturer, product.brandName].filter(Boolean).join(' · '),
        badge: alreadyAdded
          ? { text: zh ? '已添加' : 'Added', variant: 'secondary' }
          : activeInfo !== undefined
            ? {
                text: zh
                  ? `本诊已开 ${activeInfo.totalQuantity}${activeInfo.unit}`
                  : `Active: ${activeInfo.totalQuantity}${activeInfo.unit ? ` ${activeInfo.unit}` : ''}`,
                variant: 'warning',
              }
            : { text: zh ? '外延' : 'Ext', variant: 'outline' },
        disabled: Boolean(disabledReason),
        disabledReason: alreadyAdded ? undefined : disabledReason,
        item: { kind: 'reference', product },
      }
    })
  }, [activeMedicationById, adoptedCatalogIds, atCapacity, canCombineWithCurrentItems, catalog, catalogSource, locale, referenceSearch.data?.items, searchInput, zh])

  const agentProposedCatalogIds = useMemo(() => {
    const ids = new Set<string>()
    for (const draft of safeRxDrafts) {
      const parsed = parseAgentPrescriptionItem(draft)
      if (parsed !== undefined) ids.add(parsed.catalogItemId)
    }
    return ids
  }, [safeRxDrafts])

  const quickStripItems = useMemo<InlineQuickChipItem[]>(() => {
    if (catalogSource !== 'local') return []
    return catalog
      .filter(med => !excludedCatalogIds.has(med.id) && !activeMedicationById.has(med.id) && !agentProposedCatalogIds.has(med.id) && canCombineWithCurrentItems(med))
      .slice(0, 6)
      .map(med => ({
        id: med.id,
        label: zh ? med.nameZh : med.nameEn,
        disabled: atCapacity,
      }))
  }, [activeMedicationById, agentProposedCatalogIds, atCapacity, canCombineWithCurrentItems, catalog, catalogSource, excludedCatalogIds, zh])

  const expiredRemovals = safeRxDrafts.filter(draft => draft.kind === 'list-remove' && draft.committedRow)
  const removeDraftByRowId = useMemo(() => {
    const map = new Map<string, ChangesetAgentDraftEntry>()
    for (const draft of safeRxDrafts) {
      if (draft.kind === 'list-remove' && !draft.committedRow && draft.rowId !== undefined) {
        map.set(draft.rowId, draft)
      }
    }
    return map
  }, [safeRxDrafts])

  const agentAddRxRows = useMemo(() => (
    safeRxDrafts
      .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
      .flatMap((draft) => {
        const parsed = parseAgentPrescriptionItem(draft)
        return parsed === undefined ? [] : [{ draft, item: parsed }]
      })
  ), [safeRxDrafts])

  const formatMedicationRowSummary = (item: PrescriptionGroupItem) => {
    const catalogEntry = catalogById.get(item.catalogItemId)
    const refProd = lookupReferenceProduct(item.catalogItemId)
    const label = refProd?.genericName
      ?? (zh ? catalogEntry?.nameZh : catalogEntry?.nameEn)
      ?? (zh ? '药品资料暂不可用' : 'Medication details unavailable')
    const { specText, unit } = resolveMedicationDisplayMeta(
      refProd === undefined ? {} : { referenceProduct: refProd },
      catalogEntry,
    )
    const summary = [
      specText || undefined,
      `${zh ? '单次 ' : 'Dose '}${item.doseText}`,
      formatMedicationFrequency(item.frequencyCode, locale),
      formatMedicationRoute(item.routeCode, locale),
      item.courseDays !== undefined ? `${item.courseDays} ${messages.days}` : undefined,
      unit ? `${item.quantity} ${unit}` : `${messages.quantity} ${item.quantity}`,
      item.instructions,
    ].filter(Boolean).join(' · ')
    return { label, summary, refProd, catalogEntry, specText, unit }
  }

  const conclusionModeControl = readOnly || noMedicationConclusion !== undefined ? null : (
    <div className="flex flex-wrap items-center gap-2">
      <ToggleGroup
        aria-labelledby="medication-conclusion-heading"
        className="max-w-full flex-wrap"
        data-view-switch=""
        disabled={mutationPending}
        onValueChange={(value) => {
          const selectedMode = value[0]
          if (selectedMode === 'prescription' || selectedMode === 'no-medication') {
            void switchMode(selectedMode)
          }
        }}
        size="sm"
        spacing={1}
        value={[mode]}
        variant="outline"
      >
        <ToggleGroupItem value="prescription">{messages.prescriptionMode}</ToggleGroupItem>
        <ToggleGroupItem
          aria-describedby={hasActivePrescription ? `no-medication-disabled-hint-${detail.caseId}` : undefined}
          disabled={hasActivePrescription || mutationPending}
          title={hasActivePrescription
            ? (zh ? '存在生效处方，需先撤回全部生效处方后才可确认无需用药' : 'Withdraw all active prescriptions before confirming no medication')
            : undefined}
          value="no-medication"
        >
          {messages.noMedicationMode}
        </ToggleGroupItem>
      </ToggleGroup>
      {hasActivePrescription ? (
        <span
          className="text-xs text-muted-foreground"
          data-testid="no-medication-disabled-hint"
          id={`no-medication-disabled-hint-${detail.caseId}`}
        >
          {zh ? '存在生效处方，需先撤回全部生效处方后才可确认无需用药' : 'Withdraw all active prescriptions before confirming no medication'}
        </span>
      ) : null}
    </div>
  )

  const serverNoMedReason = typeof noMedGroup?.payload.reason === 'string' ? noMedGroup.payload.reason : undefined
  const noMedReasonResolution = resolveScalarFieldDraftState({
    group: noMedGroup,
    fieldPath: 'medicationConclusion.reason',
    doctorHasWritten: serverNoMedReason !== undefined || localNoMedReason !== undefined,
    previewGroup: noMedPreviewGroup,
  })
  const noMedDraftIds = batchDraftIds([
    ...(!hasActivePrescription ? decisionDrafts : []),
    ...(noMedReasonResolution.mode === 'fill' ? [noMedReasonResolution.draft] : []),
  ])
  const displayedNoMedReason = localNoMedReason
    ?? serverNoMedReason
    ?? (noMedReasonResolution.mode === 'fill' ? noMedReasonResolution.draftValue : '')

  const noMedicationPanel = readOnly || noMedicationConclusion !== undefined || mode !== 'no-medication' ? null : (
    <section aria-label={messages.confirmNoMedication} className="flex min-w-0 flex-col gap-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{messages.confirmNoMedication}</span>
        {noMedGroup !== undefined && noMedUnadoptedCount > 0 ? (
          <SectionDraftToolbar
            disabled={readOnly}
            hasNonStaleDrafts={noMedDraftIds.length > 0}
            latestTurnId={latestTurnIdInGroup(noMedGroup)}
            locale={locale}
            onAdoptAll={() => {
              controller?.adoptMutation.mutate({ scope: 'section', groupId: noMedGroup.groupId, draftIds: noMedDraftIds })
            }}
            onUndoTurn={(turnId) => {
              controller?.dismissMutation.mutate({ mode: 'turn', turnId })
            }}
            pending={mutationPending}
            unadoptedCount={noMedUnadoptedCount}
          />
        ) : null}
      </div>
      <Field className="flex flex-col gap-1.5">
        <FieldLabel htmlFor={`no-medication-reason-${detail.caseId}`}>
          {zh ? '无需用药说明（选填）' : 'No-medication rationale (optional)'}
        </FieldLabel>
        <InlineDraftFieldWrapper
          currentDoctorValue={displayedNoMedReason}
          disabled={readOnly}
          fieldPath="medicationConclusion.reason"
          locale={locale}
          onAdoptFill={(draft, confirmStale) => {
            if (noMedGroup === undefined) return
            controller?.adoptMutation.mutate({
              scope: 'entry',
              groupId: noMedGroup.groupId,
              draftId: draft.draftId,
              ...(confirmStale ? { confirmStale: true } : {}),
            })
          }}
          onAppendSuggestion={(draft, nextValue, confirmStale) => {
            void flushNoMedReason(nextValue, draft.draftId, confirmStale === true, confirmStale)
          }}
          onDismissDraft={(draftId) => {
            if (noMedGroup) controller?.dismissDraft(noMedGroup.groupId, draftId)
          }}
          onReplaceWithSuggestion={(draft, nextValue, confirmStale) => {
            void flushNoMedReason(nextValue, draft.draftId, confirmStale === true, confirmStale)
          }}
          pending={mutationPending}
          resolution={noMedReasonResolution}
        >
          <Textarea
            disabled={readOnly}
            id={`no-medication-reason-${detail.caseId}`}
            maxLength={500}
            onBlur={() => {
              if (localNoMedReason !== undefined) void flushNoMedReason(localNoMedReason)
            }}
            onChange={event => handleNoMedReasonChange(
              event.currentTarget.value,
              noMedReasonResolution.mode === 'fill' ? noMedReasonResolution.draft.draftId : undefined,
            )}
            placeholder={zh ? '例如：症状轻微，建议观察随访。' : 'Optional clinical rationale…'}
            rows={2}
            value={displayedNoMedReason}
          />
        </InlineDraftFieldWrapper>
      </Field>
      {noMedSaveFailedRef.current ? <div className="flex flex-col gap-2">
        <p role="alert" className="text-sm text-destructive">{zh ? '说明尚未保存，本地输入已保留。请核对已保存内容后重试；保存成功前不能签批。' : 'Your local rationale is preserved. Review the saved content and retry before signing.'}</p>
        <p className="whitespace-pre-wrap text-sm">{zh ? '已保存说明：' : 'Saved rationale: '}{serverNoMedReason ?? (zh ? '空' : 'Empty')}</p>
        {reviewReason && <p className="whitespace-pre-wrap">{zh ? '引用资料已更新，请核对并确认采纳说明' : 'Source data changed. Review and confirm rationale'} · {reason.value}</p>}
        <Button data-agent-responsibility="" type="button" size="sm" variant="outline" disabled={readOnly || mutationPending} onClick={() => {
          if (reason && noMedEditRef.current === reason) void flushNoMedReason(reason.value, reason.adoptedFromDraftId, true, reviewReason ? true : reason.confirmStale)
        }}>{zh ? (editError instanceof ApiClientError && editError.status === 409 ? '核对后重试保存' : '重试保存') : 'Retry save'}</Button>
      </div> : null}
      {readOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} />}
    </section>
  )

  const confirmedDiagnosisSummary = (detail.diagnosis?.confirmation?.entries ?? [])
    .filter(entry => entry.verificationStatus === undefined || entry.verificationStatus === 'confirmed')
    .map(entry => `${entry.display} ${entry.code}`)
    .join('、')
  const diagnosisNotAllowedText = confirmedDiagnosisSummary.length > 0
    ? (zh ? `诊断「${confirmedDiagnosisSummary}」不在这味药的适应证内` : `The diagnosis "${confirmedDiagnosisSummary}" is outside this medication's indications`)
    : undefined
  const signError = controller?.signMutation.error ?? null
  const signErrorVariables = controller?.signMutation.variables
  const currentChangesetRev = controller?.changeset?.rev
  const currentRxGroupId = rxGroup?.groupId
  const directDisallowedCatalogIds = useMemo(() => {
    const ids = new Set<string>()
    const collect = (error: unknown) => {
      if (!(error instanceof ApiClientError)) return
      if (error.reason !== 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED' && error.code !== 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED') return
      const parsed = prescriptionDiagnosisNotAllowedDetailsSchema.safeParse(error.details)
      if (parsed.success) {
        for (const id of parsed.data.medicationCatalogItemIds) ids.add(id)
      }
    }
    collect(editError)
    if (
      currentRxGroupId !== undefined
      && currentChangesetRev !== undefined
      && signErrorVariables?.expectedRev === currentChangesetRev
      && signErrorVariables.selectedGroupIds.includes(currentRxGroupId)
    ) {
      collect(signError)
    }
    return ids
  }, [currentChangesetRev, currentRxGroupId, editError, signError, signErrorVariables])

  const formatPrescriptionIssues = (item: PrescriptionGroupItem, rawIssues: ReturnType<typeof extractRowIssues>) => {
    const mapped = rawIssues.map(issue => (
      issue.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED' && diagnosisNotAllowedText !== undefined
        ? { ...issue, message: diagnosisNotAllowedText }
        : issue
    ))
    if (
      directDisallowedCatalogIds.has(item.catalogItemId)
      && !mapped.some(issue => issue.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED')
    ) {
      mapped.push({
        severity: 'hard-block',
        code: 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
        message: diagnosisNotAllowedText ?? messages.prescriptionIssueReason_diagnosisNotAllowed,
      })
    }
    return mapped
  }

  const adoptedRowIssues = adoptedItems.map(item => ({
    item,
    issues: formatPrescriptionIssues(item, extractRowIssues({
      rowId: item.rowId,
      draft: removeDraftByRowId.get(item.rowId),
      previewGroup: rxPreviewGroup,
    })),
  }))
  const agentRowIssues = agentAddRxRows.map(({ draft, item }) => ({
    draft,
    item,
    issues: formatPrescriptionIssues(item, extractRowIssues({
      rowId: item.rowId,
      draft,
      previewGroup: rxPreviewGroup,
    })),
  }))
  const rejectedIndicationCount = adoptedRowIssues.filter(entry => entry.issues.some(issue => issue.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED')).length
    + agentRowIssues.filter(entry => entry.issues.some(issue => issue.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED')).length

  const draftIds = batchDraftIds([
    ...agentAddRxRows.map(({ draft }) => draft),
    ...adoptedItems.flatMap(({ rowId }) => {
      const removal = removeDraftByRowId.get(rowId)
      const fills = rowFillDrafts(rxGroup, rowId)
      return removal ? [removal, ...fills] : fills
    }),
  ])

  const estimatedTotalFen = useMemo(() => {
    let total = 0
    let hasPriced = false
    for (const item of adoptedItems) {
      const med = catalogById.get(item.catalogItemId)
      if (med?.priceFen !== undefined) {
        total += med.priceFen * item.quantity
        hasPriced = true
      }
    }
    return hasPriced ? total : undefined
  }, [adoptedItems, catalogById])

  const refTotal = referenceSearch.data?.total ?? 0
  const refPageSize = referenceSearch.data?.pageSize ?? 20
  const refTotalPages = Math.max(1, Math.ceil(refTotal / refPageSize))

  const searchFooterHint = catalogSource === 'local'
    ? (autocompleteOptions.length === 0 ? (
        <div className="flex items-center justify-between gap-2">
          <span>{zh ? '如需开具电子外延处方：' : 'Need external Rx?'}</span>
          <Button
            onClick={() => {
              setCatalogSource('reference')
              setLastRefQuery(searchInput.trim())
              setSearchPage(1)
              referenceSearch.onSearch(searchInput.trim(), 1)
            }}
            onMouseDown={event => event.preventDefault()}
            size="xs"
            type="button"
            variant="outline"
          >
            {zh ? '切换至国家参考目录' : 'Switch to national reference'}
          </Button>
        </div>
      ) : undefined)
    : (refTotalPages > 1 ? (
        <div className="flex items-center justify-between gap-2">
          <span>{zh ? `共 ${refTotal} 条 · 第 ${searchPage}/${refTotalPages} 页` : `${refTotal} total · Page ${searchPage}/${refTotalPages}`}</span>
          <div className="flex items-center gap-1">
            <Button
              disabled={searchPage <= 1 || referenceSearch.isFetching}
              onClick={() => {
                const next = Math.max(1, searchPage - 1)
                setSearchPage(next)
                referenceSearch.onSearch(lastRefQuery ?? searchInput.trim(), next)
              }}
              onMouseDown={event => event.preventDefault()}
              size="xs"
              type="button"
              variant="outline"
            >
              {zh ? '上一页' : 'Previous'}
            </Button>
            <Button
              disabled={searchPage >= refTotalPages || referenceSearch.isFetching}
              onClick={() => {
                const next = Math.min(refTotalPages, searchPage + 1)
                setSearchPage(next)
                referenceSearch.onSearch(lastRefQuery ?? searchInput.trim(), next)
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
      ) : undefined)

  const orderSet = useOrderSetApplier({
    disabled: !canEditDraft || mutationPending,
    itemKinds: ['medication'],
    locale,
    onApply: handleApplyOrderSet,
    target: { caseId: detail.caseId, scope: 'outpatient' },
  })

  const hasExternalAdoptedItems = adoptedItems.some(item => !catalogById.has(item.catalogItemId))
  const hasLocalAdoptedItems = adoptedItems.some(item => catalogById.has(item.catalogItemId))
  const hasMixedAdoptedSources = hasExternalAdoptedItems && hasLocalAdoptedItems

  const pendingPrescriptionSection = mode !== 'prescription' || noMedicationConclusion !== undefined
    || !showAdditionalPrescriptionDraft ? null : (
    <section aria-label={zh ? '待签批处方清单' : 'Pending prescription items'} className="flex min-w-0 flex-col gap-2.5">
      {resolvedReferences.error === null ? null : (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{zh ? '药品资料读取失败，请重试后核对。' : 'Medication details could not be loaded.'}</span>
            <Button onClick={resolvedReferences.retry} size="xs" type="button" variant="outline">
              {zh ? '重试读取药品资料' : 'Retry medication details'}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {rejectedIndicationCount === 0 ? null : (
        <Alert variant="destructive">
          <AlertDescription>{zh ? `${rejectedIndicationCount} 味药不能开具` : `${rejectedIndicationCount} medications cannot be issued`}</AlertDescription>
        </Alert>
      )}

      {expiredRemovals.map(draft => (
        <CommittedRowRemoval
          disabled={readOnly}
          draft={draft}
          key={draft.draftId}
          locale={locale}
          onDismiss={draftId => rxGroup && controller?.dismissDraft(rxGroup.groupId, draftId)}
          pending={mutationPending}
        />
      ))}

      <InlineOrderGridFrame
        feedbackStrip={canEditDraft ? <OrderSetFeedbackBanner applier={orderSet} /> : undefined}
        footer={estimatedTotalFen !== undefined || hasExternalAdoptedItems ? (
          <div className="ml-auto flex flex-wrap items-center gap-3">
            {hasExternalAdoptedItems ? (
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {zh ? '外延药不在本院计费' : 'External meds not billed locally'}
              </span>
            ) : null}
            {estimatedTotalFen !== undefined ? (
              <InlineOrderEstimatedTotal
                amount={formatFen(estimatedTotalFen, locale)}
                label={hasExternalAdoptedItems
                  ? (zh ? '预估本院药费' : 'Est. hospital')
                  : (zh ? '预估药费' : 'Est. total')}
              />
            ) : null}
          </div>
        ) : undefined}
        header={(
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span aria-hidden="true" className="font-serif text-base leading-none font-bold italic text-info">Rp</span>
              <h4 className="text-xs font-semibold text-foreground">
                {hasActivePrescription
                  ? (zh ? '补开新处方草稿' : 'Follow-up prescription draft')
                  : (zh ? '处方草稿' : 'Prescription draft')}
              </h4>
              <Badge className="font-mono tabular-nums" variant="outline">
                {zh ? `已选 ${adoptedItems.length} 味` : `${adoptedItems.length} med(s)`}
              </Badge>
              {hasActivePrescription && additionalDraftRequested && adoptedItems.length === 0 && rxGroup === undefined ? (
                <Button
                  disabled={mutationPending}
                  onClick={() => setAdditionalDraftRequested(false)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '收起补开' : 'Cancel'}
                </Button>
              ) : null}
              {canEditDraft && adoptedItems.length > 0 ? (
                <Button
                  agentResponsibility
                  disabled={mutationPending}
                  onClick={() => setDeleteDraftOpen(true)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon aria-hidden="true" data-icon="inline-start" />
                  {messages.deletePrescriptionDraft}
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canEditDraft ? (
                <ToggleGroup
                  aria-label={zh ? '药品目录来源' : 'Medication catalog source'}
                  className="flex-wrap"
                  data-view-switch=""
                  onValueChange={(values) => {
                    const next = values[0]
                    if (next === 'local' || next === 'reference') {
                      setCatalogSource(next)
                      if (next === 'reference' && lastRefQuery === null) {
                        setLastRefQuery(searchInput.trim())
                        setSearchPage(1)
                        referenceSearch.onSearch(searchInput.trim(), 1)
                      }
                    }
                  }}
                  size="sm"
                  value={[catalogSource]}
                  variant="outline"
                >
                  <ToggleGroupItem className="h-7 gap-1 px-2 text-xs" value="local">
                    <span>{zh ? '本院药房' : 'Hospital pharmacy'}</span>
                  </ToggleGroupItem>
                  <ToggleGroupItem className="h-7 gap-1 px-2 text-xs" value="reference">
                    <span>{zh ? '国家参考目录' : 'National reference'}</span>
                  </ToggleGroupItem>
                </ToggleGroup>
              ) : null}
              {!readOnly && rxGroup !== undefined && rxUnadoptedCount > 0 ? (
                <SectionDraftToolbar
                  disabled={readOnly}
                  hasNonStaleDrafts={draftIds.length > 0}
                  latestTurnId={latestTurnIdInGroup(rxGroup)}
                  locale={locale}
                  onAdoptAll={() => {
                    controller?.adoptMutation.mutate({ scope: 'section', groupId: rxGroup.groupId, draftIds })
                  }}
                  onUndoTurn={(turnId) => {
                    controller?.dismissMutation.mutate({ mode: 'turn', turnId })
                  }}
                  pending={mutationPending}
                  unadoptedCount={rxUnadoptedCount}
                />
              ) : null}
            </div>
          </>
        )}
        quickStrip={canEditDraft && (quickStripItems.length > 0 || orderSet.hasOptions) ? (
          <InlineOrderGridQuickStrip
            agentResponsibility
            disabled={mutationPending}
            items={quickStripItems}
            label={zh ? '常用药：' : 'Quick add:'}
            leading={orderSet.hasOptions ? <OrderSetQuickChips applier={orderSet} /> : undefined}
            locale={locale}
            onPick={(id) => {
              const med = catalogById.get(id)
              if (med) void addLocalMedicationWithDefaults(med)
            }}
          />
        ) : undefined}
      >
        {draftSplitPreview !== undefined ? (
          <div
            className={cn(
              'flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs',
              draftSplitPreview.prescriptionCount > 1
                ? 'bg-info/10 text-foreground'
                : 'bg-muted/35 text-muted-foreground',
            )}
            data-testid="prescription-split-preview"
            role="status"
          >
            <span className="font-medium">{formatPrescriptionSplitSummary(draftSplitPreview, locale)}</span>
            {draftSplitPreview.prescriptionCount > 1 ? (
              <span className="text-muted-foreground">
                {zh ? '每张最多 5 味，本院与外延自动分张' : 'Up to 5 meds per Rx; hospital & external split automatically'}
              </span>
            ) : null}
          </div>
        ) : null}

        <Table className="min-w-[780px]">
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <TableHead className="w-8 text-xs">#</TableHead>
              <TableHead className="min-w-48 text-xs">{zh ? '药品通用名 & 规格' : 'Medication & Spec'}</TableHead>
              <TableHead className="w-28 text-xs">{zh ? '单次剂量' : 'Dose'}</TableHead>
              <TableHead className="w-32 text-xs">{zh ? '频次' : 'Freq'}</TableHead>
              <TableHead className="w-28 text-xs">{zh ? '途径' : 'Route'}</TableHead>
              <TableHead className="w-24 text-xs">{zh ? '疗程' : 'Course'}</TableHead>
              <TableHead className="w-36 text-xs">{zh ? '总量' : 'Qty'}</TableHead>
              <TableHead className="w-20 text-right text-xs">{zh ? '金额' : 'Amount'}</TableHead>
              <TableHead className="w-22 text-right text-xs"><span className="sr-only">{zh ? '操作' : 'Actions'}</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {adoptedRowIssues.length === 0 && agentRowIssues.length === 0 && expiredRemovals.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell className="py-4 text-center text-xs text-muted-foreground" colSpan={9}>
                  {zh ? '暂无待签批处方药品，添加药品后请在底部签批栏统一签批。' : 'No pending prescription medications.'}
                </TableCell>
              </TableRow>
            ) : null}

            {adoptedRowIssues.map(({ item, issues }, index) => {
              const { label, refProd, catalogEntry, specText, unit } = formatMedicationRowSummary(item)
              const removeDraft = removeDraftByRowId.get(item.rowId)
              const hasIndicationError = issues.some(issue => issue.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED')
              const hasHardBlock = issues.some(issue => issue.severity === 'hard-block')
              const allowedRoutes: readonly MedicationRoute[] = catalogEntry?.allowedRouteCodes
                ?? refProd?.allowedRouteCodes
                ?? [item.routeCode]
              const autoQty = catalogEntry === undefined
                ? undefined
                : computePrescriptionRegimenQuantity(catalogEntry, {
                    doseText: item.doseText,
                    frequencyCode: item.frequencyCode,
                    courseDays: item.courseDays ?? catalogEntry.defaultCourseDays,
                  }) ?? catalogEntry.defaultQuantity
              const isManual = manualQuantityRows.has(item.rowId)
                || (autoQty !== undefined && item.quantity !== autoQty)
              const refVariants = refProd === undefined
                ? []
                : (referenceVariantsByKey.get(referenceProductGroupKey(refProd)) ?? [refProd])
              const lineAmountFen = catalogEntry?.priceFen === undefined ? undefined : catalogEntry.priceFen * item.quantity
              const activeInfo = activeMedicationById.get(item.catalogItemId)
              const cumulativeQuantity = activeInfo === undefined ? undefined : activeInfo.totalQuantity + item.quantity
              const maxVisitQuantity = catalogEntry === undefined
                ? undefined
                : medicationMaxVisitQuantity(
                    catalogEntry,
                    item.courseDays ?? catalogEntry.defaultCourseDays,
                    item.frequencyCode,
                  )
              const cumulativeExceeded = cumulativeQuantity !== undefined
                && maxVisitQuantity !== undefined
                && cumulativeQuantity > maxVisitQuantity
              const rowReadOnly = readOnly || !canEditDraft || removeDraft !== undefined || (catalogEntry === undefined && refProd === undefined)
              const rowDisabled = rowReadOnly || mutationPending

              return (
                <TableRow
                  aria-label={label}
                  className={cn(
                    'group/row align-top',
                    (hasIndicationError || hasHardBlock || cumulativeExceeded) && 'border-destructive/40 bg-destructive/5',
                    removeDraft !== undefined && 'bg-destructive/5',
                  )}
                  data-changeset-field={`prescription.items[${item.rowId}]`}
                  data-changeset-row-mode={removeDraft === undefined ? 'adopted' : 'agent-remove'}
                  key={item.rowId}
                >
                  <TableCell className="py-2 font-mono text-xs text-muted-foreground tabular-nums">
                    {index + 1}
                  </TableCell>
                  <TableCell className="py-2 whitespace-normal">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span
                          className={cn('text-sm font-medium break-words', removeDraft !== undefined && 'line-through text-muted-foreground')}
                          data-agent-medication-name=""
                        >
                          {label}
                        </span>
                        {refProd !== undefined || !catalogById.has(item.catalogItemId) ? (
                          <Badge className="px-1.5 text-[10px]" variant="outline">{zh ? '外延' : 'Ext'}</Badge>
                        ) : hasMixedAdoptedSources ? (
                          <Badge className="px-1.5 text-[10px]" variant="secondary">{zh ? '本院' : 'Local'}</Badge>
                        ) : null}
                        {activeInfo !== undefined && cumulativeQuantity !== undefined ? (
                          <Badge
                            className={cn(
                              'px-1.5 text-[10px] tabular-nums',
                              cumulativeExceeded
                                ? 'border-destructive/50 bg-destructive/10 text-destructive'
                                : 'border-warning/50 bg-warning/10 text-warning',
                            )}
                            data-refill-warning={item.catalogItemId}
                            variant="outline"
                          >
                            {cumulativeExceeded
                              ? (zh
                                  ? `本诊已开 ${activeInfo.totalQuantity}${unit} · 累计 ${cumulativeQuantity}${unit} 超上限 ${maxVisitQuantity}${unit}`
                                  : `Active ${activeInfo.totalQuantity} · total ${cumulativeQuantity} exceeds max ${maxVisitQuantity}`)
                              : (zh
                                  ? `本诊已开 ${activeInfo.totalQuantity}${unit} · 累计 ${cumulativeQuantity}${unit}`
                                  : `Active ${activeInfo.totalQuantity} · total ${cumulativeQuantity}`)}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        {refProd !== undefined ? (
                          <>
                            <span>{refProd.strength}</span>
                            <span>·</span>
                            <InlineReferencePackageCell
                              busy={mutationPending}
                              disabled={rowReadOnly}
                              locale={locale}
                              medicationLabel={label}
                              onSelectVariant={variant => updateRowFields(item, { catalogItemId: variant.id })}
                              product={refProd}
                              variants={refVariants}
                            />
                          </>
                        ) : specText ? (
                          <span title={catalogEntry?.packageDescription}>{specText}</span>
                        ) : null}
                      </div>
                      {!readOnly && canEditDraft && removeDraft === undefined ? (
                        <InlinePrescriptionInstructionsCell
                          changesetRev={currentChangesetRev ?? 0}
                          disabled={rowDisabled}
                          locale={locale}
                          medicationLabel={label}
                          onCommit={(next, opts) => updateRowInstructions(item, next, opts)}
                          value={item.instructions ?? ''}
                        />
                      ) : item.instructions ? (
                        <span className="text-[11px] text-muted-foreground">{item.instructions}</span>
                      ) : null}
                      <OrderSetRiskNotes catalogItemId={item.catalogItemId} locale={locale} risks={risks} />
                      <ListRowFieldDrafts
                        controller={controller}
                        disabled={readOnly}
                        group={rxGroup}
                        locale={locale}
                        previewGroup={rxPreviewGroup}
                        rowId={item.rowId}
                      />
                      <ClinicalFieldIssueList issues={issues} locale={locale} stale={removeDraft?.stale ?? false} />
                    </div>
                  </TableCell>
                  <TableCell className="py-2 align-middle">
                    <InlinePrescriptionDoseCell
                      busy={mutationPending}
                      disabled={rowReadOnly}
                      frequencyCode={item.frequencyCode}
                      locale={locale}
                      medication={catalogEntry}
                      medicationLabel={label}
                      onCommit={nextDose => updateRowFields(item, { doseText: nextDose })}
                      value={item.doseText}
                    />
                  </TableCell>
                  <TableCell className="py-2 align-middle">
                    <InlinePrescriptionFrequencyCell
                      busy={mutationPending}
                      disabled={rowReadOnly}
                      locale={locale}
                      medication={catalogEntry}
                      medicationLabel={label}
                      onCommit={nextFreq => updateRowFields(item, { frequencyCode: nextFreq })}
                      value={item.frequencyCode}
                    />
                  </TableCell>
                  <TableCell className="py-2 align-middle">
                    <InlinePrescriptionRouteCell
                      allowedRouteCodes={allowedRoutes}
                      busy={mutationPending}
                      disabled={rowReadOnly}
                      locale={locale}
                      medicationLabel={label}
                      onCommit={nextRoute => updateRowFields(item, { routeCode: nextRoute })}
                      value={item.routeCode}
                    />
                  </TableCell>
                  <TableCell className="py-2 align-middle">
                    <InlinePrescriptionCourseCell
                      busy={mutationPending}
                      disabled={rowReadOnly}
                      locale={locale}
                      medication={catalogEntry}
                      medicationLabel={label}
                      onCommit={nextDays => updateRowFields(item, { courseDays: nextDays })}
                      value={item.courseDays ?? catalogEntry?.defaultCourseDays ?? 3}
                    />
                  </TableCell>
                  <TableCell className="py-2 align-middle">
                    <InlinePrescriptionQuantityCell
                      autoQuantity={autoQty}
                      courseDays={item.courseDays ?? catalogEntry?.defaultCourseDays ?? 3}
                      disabled={rowDisabled}
                      frequencyCode={item.frequencyCode}
                      isManual={isManual}
                      locale={locale}
                      medication={catalogEntry}
                      medicationLabel={label}
                      onCommitManual={nextQty => updateRowFields(item, { quantity: nextQty }, { quantityMode: 'manual' })}
                      onResetAuto={nextAuto => updateRowFields(item, { quantity: nextAuto }, { quantityMode: 'reset-auto' })}
                      unit={unit}
                      value={item.quantity}
                    />
                  </TableCell>
                  <TableCell className="py-2 text-right align-middle font-mono text-xs tabular-nums">
                    {refProd !== undefined ? (
                      <span className="text-muted-foreground">{zh ? '外延' : 'Ext'}</span>
                    ) : lineAmountFen !== undefined ? (
                      formatFen(lineAmountFen, locale)
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="py-2 text-right align-middle">
                    <div className="flex items-center justify-end gap-1">
                      <MedicationInsertTriggerButton
                        locale={locale}
                        onOpen={() => setPageInsertTarget(insertTargetFor(item.catalogItemId, refProd))}
                      />
                      {!readOnly && canEditDraft && removeDraft !== undefined && rxGroup !== undefined ? (
                        <>
                          <Button
                            agentResponsibility
                            disabled={mutationPending}
                            onClick={() => controller?.adoptMutation.mutate({
                              scope: 'entry',
                              groupId: rxGroup.groupId,
                              draftId: removeDraft.draftId,
                              ...(removeDraft.stale ? { confirmStale: true } : {}),
                            })}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {removeDraft.stale ? (zh ? '核对并移除' : 'Verify & remove') : (zh ? '采纳' : 'Adopt')}
                          </Button>
                          <Button
                            agentResponsibility
                            aria-label={zh ? '丢弃' : 'Dismiss'}
                            disabled={mutationPending}
                            onClick={() => controller?.dismissDraft(rxGroup.groupId, removeDraft.draftId)}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <XIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                          </Button>
                        </>
                      ) : !readOnly && canEditDraft ? (
                        <Button
                          agentResponsibility
                          aria-label={`${zh ? '移除' : 'Remove'} ${label}`}
                          className="text-muted-foreground hover:text-destructive"
                          disabled={mutationPending}
                          onClick={() => removeMedicationRow(item.rowId)}
                          size="icon-xs"
                          title={zh ? '移除' : 'Remove'}
                          type="button"
                          variant="ghost"
                        >
                          <XIcon aria-hidden="true" className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}

            {agentRowIssues.map(({ draft, item, issues }) => {
              const { label, summary, refProd } = formatMedicationRowSummary(item)
              return (
                <TableRow className="bg-info/5 hover:bg-info/5" key={draft.draftId}>
                  <TableCell className="p-1.5 whitespace-normal" colSpan={9}>
                    <InlineDraftListRow
                      actions={
                        <MedicationInsertTriggerButton
                          locale={locale}
                          onOpen={() => setPageInsertTarget(insertTargetFor(item.catalogItemId, refProd))}
                        />
                      }
                      disabled={readOnly}
                      draft={draft}
                      fieldPath={draft.fieldPath}
                      issues={issues}
                      locale={locale}
                      mode="agent-add"
                      onAdopt={(confirmStale) => {
                        if (rxGroup === undefined) return
                        controller?.adoptMutation.mutate({
                          scope: 'entry',
                          groupId: rxGroup.groupId,
                          draftId: draft.draftId,
                          ...(confirmStale ? { confirmStale: true } : {}),
                        })
                      }}
                      onDismiss={() => {
                        if (rxGroup) controller?.dismissDraft(rxGroup.groupId, draft.draftId)
                      }}
                      pending={mutationPending}
                      rowLabel={label}
                      stale={draft.stale}
                    >
                      <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                        <span className="font-medium text-foreground break-words">{label}</span>
                        <span className="text-xs text-muted-foreground break-words">{summary}</span>
                      </div>
                    </InlineDraftListRow>
                  </TableCell>
                </TableRow>
              )
            })}

            {canEditDraft ? (
              <TableRow className="bg-info/5 hover:bg-info/5" data-inline-add-row="">
                <TableCell className="px-3 py-2" colSpan={9}>
                  <InlineCatalogAddRow
                    agentResponsibility
                    catalogType="medication"
                    disabled={mutationPending || atCapacity}
                    emptyText={
                      catalogSource === 'local'
                        ? (catalog.length === 0
                            ? (zh ? '当前暂无可用的本院门诊药品。' : 'No hospital pharmacy medications available.')
                            : (zh ? '本院药房暂无匹配药品。' : 'No matching hospital pharmacy medications.'))
                        : (zh ? '没有匹配的国家参考目录药品。' : 'No matching national reference medications.')
                    }
                    errorMessage={catalogSource === 'reference' && referenceSearch.isError
                      ? (zh ? '无法加载国家参考药品目录' : 'Unable to load national reference medication catalog')
                      : null}
                    footerHint={searchFooterHint}
                    headerHint={
                      catalogSource === 'local'
                        ? (zh ? '本院药房 · 支持拼音/通用名或速记（如 美托洛尔 47.5mg qd 28天）' : 'Hospital pharmacy · Search or shorthand (e.g. Metoprolol 47.5mg qd 28d)')
                        : (zh ? '国家参考目录（外延处方）· 通用名 / 商品名 / 厂家' : 'National reference (external Rx)')
                    }
                    inputAriaLabel={zh ? '搜索并添加药品' : 'Search and add medication'}
                    items={autocompleteOptions}
                    loading={catalogSource === 'reference' && referenceSearch.isFetching}
                    onOpenChange={setSearchOpen}
                    onRetry={() => referenceSearch.onSearch(lastRefQuery ?? searchInput.trim(), searchPage)}
                    onSelect={async (selection) => {
                      if (selection.kind === 'local') {
                        return addLocalMedicationWithDefaults(selection.medication)
                      }
                      return addReferenceProductWithDefaults(selection.product)
                    }}
                    onValueChange={setSearchInput}
                    placeholder={
                      atCapacity
                        ? (zh ? `已达单次草稿 ${MAX_PRESCRIPTION_DRAFT_ITEMS} 味药上限，请先签批或移除药品` : `Reached ${MAX_PRESCRIPTION_DRAFT_ITEMS}-medication limit; sign or remove an item first`)
                        : catalogSource === 'local'
                          ? (zh ? '搜索药名、拼音或速记（如 美托洛尔 47.5mg qd 28天）…' : 'Search drug or shorthand (e.g. Metoprolol 47.5mg qd 28d)…')
                          : (zh ? '搜索国家参考目录药品通用名、商品名或厂家…' : 'Search national reference generic, brand, or manufacturer…')
                    }
                    retryLabel={zh ? '重试目录' : 'Retry catalog'}
                    topAction={shorthandTopAction}
                    value={searchInput}
                  />
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </InlineOrderGridFrame>

      {readOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} requiresDefinitiveDiagnosis={needsConfirmation} />}
    </section>
  )

  const latestDisplayedAuthoredAt = displayedPrescriptions.reduce<string | undefined>(
    (latest, item) => (latest === undefined || item.authoredAt > latest ? item.authoredAt : latest),
    undefined,
  )

  const renderPrescriptionCard = (
    rx: NonNullable<NonNullable<DoctorCaseDetail['medicationConclusion']>['prescriptions']>[number],
    sequenceNumber: number,
    cardIndex: number,
  ) => {
    const isExternal = rx.category === 'external'
      || (rx.items.length > 0 && rx.items.every(item => item.referenceProduct !== undefined))
    const isActive = isActiveOutpatientPrescription(rx)
    const isWithdrawingThis = actions.withdraw.pending
      && (actions.withdraw.pendingPrescriptionId === undefined || actions.withdraw.pendingPrescriptionId === rx.id)

    return (
      <div className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3" key={rx.id}>
        <div className="flex flex-col gap-3">
          {/* 终态收敛为一行：本诊统一 Rp 序与状态徽章为主行，编号、时间与条目说明为辅，撤回动作就近；进度条继续承载发放链路。 */}
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2" data-prescription-id={rx.id} data-prescription-status="">
            <span
              className="shrink-0 font-serif text-sm leading-none font-bold italic text-info tabular-nums"
              data-prescription-sequence={sequenceNumber}
            >
              {`Rp ${sequenceNumber}`}
            </span>
            <Badge className="shrink-0 gap-1" variant={rx.status === 'returned' ? 'warning' : rx.status === 'withdrawn' ? 'outline' : 'secondary'}>
              {rx.status === 'withdrawn'
                ? <RotateCcwIcon aria-hidden="true" className="size-3" />
                : <PillIcon aria-hidden="true" className="size-3" />}
              {prescriptionStatusLabel(rx.status, messages)}
            </Badge>
            {isExternal ? (
              <Badge className="shrink-0" variant="outline">{zh ? '外延' : 'External'}</Badge>
            ) : displayedPrescriptions.length > 1 ? (
              <Badge className="shrink-0" variant="outline">{zh ? '本院' : 'Hospital'}</Badge>
            ) : null}
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              {messages.prescriptionNumber} {rx.number} · {formatClinicalDateTime(rx.authoredAt, locale)}
              {rx.authoredByName === undefined ? null : ` · ${zh ? '开方医生' : 'Prescribed by'} ${rx.authoredByName}`}
              {rx.status === 'withdrawn'
                ? rx.withdrawal === undefined ? null : ` · ${formatClinicalDateTime(rx.withdrawal.withdrawnAt, locale)}`
                : ` · ${zh ? `${rx.items.length} 味药` : `${rx.items.length} medications`}`}
            </p>
            {canNavigateToRecordRevision && rx.status !== 'withdrawn' ? (
              <Button
                className="h-auto max-w-full whitespace-normal py-1 text-left"
                onClick={() => onReviseRecord?.(`已开具门诊处方（${rx.number}，共 ${rx.items.length} 项药品）。`)}
                size="sm"
                type="button"
                variant="outline"
              >
                {zh ? '补充病历评估/处置/随访' : 'Update clinical record'}
              </Button>
            ) : null}
            {allowWithdrawal && (rx.status === 'signed' || rx.status === 'paid') ? (
              <AlertDialog pending={isWithdrawingThis}>
                <AlertDialogTrigger render={<Button disabled={actions.withdraw.pending} size="sm" type="button" variant="outline" />}>
                  <RotateCcwIcon data-icon="inline-start" />{messages.withdrawPrescription}
                </AlertDialogTrigger>
                <AlertDialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto">
                  <AlertDialogHeader>
                    <AlertDialogTitle>{messages.withdrawPrescriptionTitle}</AlertDialogTitle>
                    <AlertDialogDescription>{messages.withdrawPrescriptionDescription}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <dl className="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <dt className="text-xs text-muted-foreground">{messages.prescriptionNumber}</dt>
                      <dd className="mt-1 font-medium">{rx.number}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">{messages.prescriptionStatus}</dt>
                      <dd className="mt-1 font-medium">{prescriptionStatusLabel(rx.status, messages)}</dd>
                    </div>
                  </dl>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
                    <AlertDialogAction
                      data-agent-confirm={messages.confirmWithdrawal}
                      disabled={actions.withdraw.pending}
                      onClick={() => actions.withdraw.onSubmit(rx.id)}
                    >
                      <RotateCcwIcon data-icon="inline-start" />{messages.confirmWithdrawal}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            ) : null}
          </div>
          {!isActive ? (
            <p className="text-xs text-muted-foreground">
              {zh ? '原处方明细保留，已支付记录不会自动退款。' : 'Original prescription details are retained. Payments are not automatically refunded.'}
            </p>
          ) : isExternal ? (
            <p className="text-xs text-muted-foreground">
              {zh ? '电子外延处方已开具，不在本院收费或药房发药。' : 'External electronic prescription issued; not billed or dispensed at this hospital.'}
            </p>
          ) : (
            <ol aria-label={zh ? '处方进度' : 'Prescription progress'} className="grid min-w-0 grid-cols-3 gap-3 text-xs">
              {(['signed', 'paid', 'dispensed'] as const).map((status, index) => {
                const completed = ['signed', 'paid', 'dispensed'].indexOf(rx.status) >= index
                return (
                  <li className={cn('flex min-w-0 flex-col gap-1 border-t-2 pt-2', completed ? 'border-primary' : 'text-muted-foreground')} key={status}>
                    <span className="flex items-center gap-1">
                      {completed ? <CheckIcon aria-hidden="true" className="size-3 shrink-0" /> : null}
                      {status === 'signed'
                        ? (zh ? '开具' : 'Issuance')
                        : status === 'paid'
                          ? (zh ? '缴费' : 'Payment')
                          : (zh ? '调剂' : 'Dispensing')}
                    </span>
                    {status === 'signed' ? <span>{formatClinicalDateTime(rx.authoredAt, locale)}</span> : null}
                    {completed ? null : <span>{zh ? '待完成' : 'Pending'}</span>}
                  </li>
                )
              })}
            </ol>
          )}
        </div>
        <section
          aria-label={displayedPrescriptions.length > 1 ? `${zh ? '药品列表' : 'Medication list'} ${rx.number}` : (zh ? '药品列表' : 'Medication list')}
          className="flex min-w-0 flex-col gap-3 outline-none"
          ref={cardIndex === 0 ? recordListRef : undefined}
          tabIndex={-1}
        >
          {rx.items.length === 0 ? null : (
            <div className="min-w-0 overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{zh ? '药品通用名' : 'Medication'}</TableHead>
                    <TableHead>{zh ? '规格与包装' : 'Strength & package'}</TableHead>
                    <TableHead>{zh ? '用法用量与疗程' : 'Directions & course'}</TableHead>
                    <TableHead className="w-20">{messages.quantity}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rx.items.map((item) => {
                    const { packageDescription, specText, unit } = resolveMedicationDisplayMeta(item, catalogById.get(item.catalogItemId))
                    return (
                      <TableRow key={item.medicationRequestId}>
                        <TableCell className="whitespace-normal break-words font-medium">
                          <span className="break-words" data-agent-medication-name="">{item.display}</span>
                        </TableCell>
                        <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                          {specText ? <span title={packageDescription}>{specText}</span> : '—'}
                        </TableCell>
                        <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                          {item.doseText} · {formatMedicationFrequency(item.frequencyCode, locale)} · {formatMedicationRoute(item.routeCode, locale)} · {item.courseDays} {messages.days}{item.instructions ? ` · ${item.instructions}` : ''}
                        </TableCell>
                        <TableCell className="tabular-nums">{unit ? `${item.quantity} ${unit}` : item.quantity}</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          )}
          {readOnly || !isActive || (rx.status !== 'signed' && rx.status !== 'paid') ? null : (
            <p className="text-xs text-muted-foreground">
              {zh ? '要改药先撤回处方。' : 'Withdraw the prescription before changing medications.'}
            </p>
          )}
        </section>
      </div>
    )
  }

  const allPrescriptions = [...new Map([
    ...(state?.prescriptionHistory ?? []),
    ...(state?.prescriptions ?? []),
  ].map(item => [item.id, item])).values()]
  const allNoMedications = [...new Map([
    ...(state?.noMedicationHistory ?? []),
    ...(noMedicationConclusion === undefined ? [] : [noMedicationConclusion]),
  ].map(item => [item.id, item])).values()]
  const hasWithdrawnRecord = allPrescriptions.some(item => item.status === 'withdrawn')
    || allNoMedications.some(item => item.withdrawal !== undefined)
  const visiblePrescriptionCards = displayedPrescriptions.filter(rx => (
    rx.status !== 'withdrawn' || (readOnly && noMedicationConclusion === undefined)
  ))
  const numberedVisiblePrescriptionCards = visiblePrescriptionCards.map((rx, index) => ({
    rx,
    sequenceNumber: index + 1,
  }))
  const orderedVisiblePrescriptionCards = prescriptionSortOrder === 'asc'
    ? numberedVisiblePrescriptionCards
    : [...numberedVisiblePrescriptionCards].reverse()
  const visibleCardIds = new Set(visiblePrescriptionCards.map(rx => rx.id))
  const showActiveOrReadOnlyPrescriptionCard = visiblePrescriptionCards.length > 0
  const hasAdditionalHistoryEntries = allPrescriptions.some(rx => !visibleCardIds.has(rx.id))
    || allNoMedications.some(nm => nm.id !== noMedicationConclusion?.id)
  const showPrescriptionHistory = readOnly && showActiveOrReadOnlyPrescriptionCard
    ? hasAdditionalHistoryEntries
    : hasWithdrawnRecord || hasAdditionalHistoryEntries

  return (
    <section
      aria-labelledby="medication-conclusion-heading"
      className="flex flex-col gap-4"
      data-changeset-section="prescription"
      id={elementId}
      tabIndex={-1}
    >
      <AlertDialog pending={mutationPending} onOpenChange={setDeleteDraftOpen} open={deleteDraftOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{messages.deletePrescriptionDraftTitle}</AlertDialogTitle>
            <AlertDialogDescription>{zh ? `将删除 ${adoptedItems.length} 味待签批药品。已开具的处方不受影响。` : `Delete ${adoptedItems.length} pending medications. Issued prescriptions remain valid.`}</AlertDialogDescription>
          </AlertDialogHeader>
          {adoptedItems.length === 0 ? null : <ul className="flex flex-col gap-1.5 text-sm">
            {adoptedItems.map((item) => {
              const { label } = formatMedicationRowSummary(item)
              return (
                <li className="flex flex-wrap justify-between gap-2" key={item.rowId}>
                  <span className="font-medium">{label}</span>
                  <span className="text-muted-foreground">{messages.quantity} {item.quantity}</span>
                </li>
              )
            })}
          </ul>}
          <AlertDialogFooter>
            <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
            <AlertDialogAction
              data-agent-responsibility=""
              disabled={mutationPending}
              onClick={() => {
                void runEdits([{ groupKind: 'prescription-sheet', action: 'discard-group' }]).then((ok) => {
                  if (ok) {
                    setManualQuantityRows(new Set())
                    setDeleteDraftOpen(false)
                  }
                })
              }}
              variant="destructive"
            >
              <Trash2Icon data-icon="inline-start" />{messages.confirmDelete}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-semibold" id="medication-conclusion-heading">
          {messages.medicationConclusion}
        </h3>
        {conclusionModeControl}
        {visiblePrescriptionCards.length > 1 ? (
          <Button
            aria-label={prescriptionSortOrder === 'asc'
              ? (zh ? '切换为按时间倒序（最新在前）' : 'Switch to newest first')
              : (zh ? '切换为按时间正序（最早在前）' : 'Switch to oldest first')}
            className="ml-auto shrink-0"
            data-prescription-sort-order={prescriptionSortOrder}
            data-testid="prescription-sort-order-toggle"
            onClick={() => setPrescriptionSortOrder(current => (current === 'asc' ? 'desc' : 'asc'))}
            size="xs"
            type="button"
            variant="outline"
          >
            {prescriptionSortOrder === 'asc'
              ? <ArrowUpNarrowWideIcon aria-hidden="true" data-icon="inline-start" />
              : <ArrowDownWideNarrowIcon aria-hidden="true" data-icon="inline-start" />}
            {prescriptionSortOrder === 'asc'
              ? (zh ? '按时间正序' : 'Oldest first')
              : (zh ? '按时间倒序' : 'Newest first')}
          </Button>
        ) : null}
      </div>
      {noMedGroup && !hasActivePrescription && noMedicationConclusion === undefined ? decisionDrafts.map(draft => (
        <OutpatientSuggestionRow
          action={zh ? '采用' : 'Adopt'}
          disabled={readOnly}
          draft={draft}
          issues={draft.precheck.issues}
          key={draft.draftId}
          locale={locale}
          onAdopt={confirmStale => controller?.adoptMutation.mutate({
            scope: 'entry', groupId: noMedGroup.groupId, draftId: draft.draftId,
            ...(confirmStale ? { confirmStale: true } : {}),
          })}
          onDismiss={() => controller?.dismissDraft(noMedGroup.groupId, draft.draftId)}
          pending={mutationPending}
        >
          {zh ? '建议：' : 'Suggested: '}{messages.noMedicationMode}
        </OutpatientSuggestionRow>
      )) : null}

      {editError === null || (directDisallowedCatalogIds.size > 0 && rejectedIndicationCount > 0) ? null : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(editError, messages)}
          title={getWorkspaceErrorTitle(editError, messages, messages.operationFailed)}
        />
      )}

      <DoctorOrderWorkspace
        details={null}
        entry={readOnly || noMedicationConclusion !== undefined || mode === 'prescription' ? null : (
          <div className="flex min-w-0 flex-col gap-3 empty:hidden">
            {noMedicationPanel}
          </div>
        )}
        hasRecords={showActiveOrReadOnlyPrescriptionCard}
        pending={pendingPrescriptionSection}
        records={!showActiveOrReadOnlyPrescriptionCard ? null : (
          <div className="flex min-w-0 flex-col gap-3">
            {readOnly || !hasActivePrescription || latestDisplayedAuthoredAt === undefined ? null : (
              <DoctorRecordReviewNotice
                authoredAt={latestDisplayedAuthoredAt}
                caseId={detail.caseId}
                locale={locale}
                onReview={() => {
                  recordListRef.current?.scrollIntoView({ block: 'nearest' })
                  recordListRef.current?.focus()
                }}
              />
            )}
            {orderedVisiblePrescriptionCards.map(({ rx, sequenceNumber }, index) => renderPrescriptionCard(rx, sequenceNumber, index))}
            {!readOnly && hasActivePrescription && noMedicationConclusion === undefined && !showAdditionalPrescriptionDraft ? (
              <div className="flex items-center justify-end">
                <Button
                  data-testid="add-follow-up-prescription-btn"
                  disabled={mutationPending}
                  onClick={() => setAdditionalDraftRequested(true)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <PlusIcon aria-hidden="true" data-icon="inline-start" />
                  {zh ? '补开新处方' : 'Add follow-up prescription'}
                </Button>
              </div>
            ) : null}
            {!allowWithdrawal || actions.withdraw.error === null ? null : (
              <ErrorAlert
                message={getWorkspaceErrorMessage(actions.withdraw.error, messages)}
                title={getWorkspaceErrorTitle(actions.withdraw.error, messages, messages.operationFailed)}
              />
            )}
          </div>
        )}
      />

      {noMedicationConclusion === undefined ? null : (
        <Alert>
          <CheckIcon aria-hidden="true" />
          <AlertTitle>{messages.noMedicationConfirmed}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{messages.authoredAt} · {formatClinicalDateTime(noMedicationConclusion.authoredAt, locale)}</span>
            {withdrawNone && allowWithdrawal && !readOnly && detail.encounter.status === 'in-progress' && (
              <AlertDialog pending={withdrawNone.pending}>
                <AlertDialogTrigger render={<Button disabled={withdrawNone.pending} size="sm" type="button" variant="outline" />}>
                  <RotateCcwIcon data-icon="inline-start" />{messages.timeline_noMedicationWithdrawn}
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{zh ? '确认撤回无需用药' : 'Withdraw no-medication conclusion?'}</AlertDialogTitle>
                    <AlertDialogDescription>{messages.authoredAt} · {formatClinicalDateTime(noMedicationConclusion.authoredAt, locale)}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
                    <AlertDialogAction
                      data-agent-confirm={messages.timeline_noMedicationWithdrawn}
                      disabled={withdrawNone.pending}
                      onClick={() => withdrawNone.onSubmit(noMedicationConclusion.id)}
                    >
                      {messages.confirmWithdrawal}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            {canNavigateToRecordRevision ? (
              <Button
                className="h-auto max-w-full whitespace-normal py-1 text-left"
                onClick={() => onReviseRecord?.('本次门诊评估无需开具药物处方。')}
                size="sm"
                type="button"
                variant="outline"
              >
                {zh ? '补充病历评估/处置/随访' : 'Update clinical record'}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      )}

      {withdrawNone?.error && <ErrorAlert message={getWorkspaceErrorMessage(withdrawNone.error, messages)} title={messages.operationFailed} />}
      {!showPrescriptionHistory ? null : (
        <PrescriptionHistory
          activeNoMedicationId={noMedicationConclusion?.id}
          activePrescriptionIds={hasActivePrescription ? new Set(activePrescriptions.map(rx => rx.id)) : undefined}
          catalogById={catalogById}
          locale={locale}
          noMedications={allNoMedications}
          prescriptions={allPrescriptions}
          showWithdrawalRefundNote={!readOnly}
          withTopBorder={showActiveOrReadOnlyPrescriptionCard || noMedicationConclusion !== undefined || pendingPrescriptionSection !== null}
        />
      )}
      <MedicationPackageInsertSheet locale={locale} onClose={() => setPageInsertTarget(null)} target={pageInsertTarget} />
    </section>
  )
}

function prescriptionStatusLabel(
  status: 'dispensed' | 'paid' | 'signed' | 'withdrawn' | 'returned',
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (status === 'signed') return messages.prescriptionStatus_signed
  if (status === 'paid') return messages.prescriptionStatus_paid
  if (status === 'dispensed') return messages.prescriptionStatus_dispensed
  if (status === 'returned') return messages.prescriptionStatus_returned
  return messages.prescriptionStatus_withdrawn
}
