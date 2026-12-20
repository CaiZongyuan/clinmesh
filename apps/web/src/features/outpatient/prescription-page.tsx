import { useClinicalEditRevision, useReferenceMedicationProducts, batchDraftIds, rowFillDrafts, ListRowFieldDrafts } from '../clinical-proposal/index.ts'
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
  formatMedicationFrequency,
  formatMedicationRoute,
  medicationCombinationConflict,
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
  CheckIcon,
  CircleAlertIcon,
  PillIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import {
  getWorkspaceErrorMessage,
  getWorkspaceErrorTitle,
} from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  InlineDraftFieldWrapper,
  rejectedStaleDraftId,
  CommittedRowRemoval,
  InlineDraftListRow,
  SectionDraftToolbar,
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  filterSafeAgentDrafts,
  resolveListRowDisplayDrafts,
  findOpenDraftGroup,
  latestTurnIdInGroup,
  resolveScalarFieldDraftState,
  type ClinicalChangesetController,
} from '../clinical-proposal/index.ts'
import {
  MedicationInsertTriggerButton,
  MedicationPackageInsertSheet,
  OrderSetRiskNotes,
  OrderSetSelectorBar,
  orderSetExcludedIds,
  useOrderSetRisks,
  type MedicationPackageInsertTarget,
} from '../pharmacy/index.ts'
import {
  MedicationComposerDialog,
  localMedicationInsertTarget,
  referenceProductInsertTarget,
  resolveMedicationDisplayMeta,
  type MedicationCatalogSelection,
  type MedicationComposerFields,
  type MedicationComposerTarget,
  type ReferenceCatalogSearches,
} from './catalog-picker-dialogs.tsx'
import { OutpatientSuggestionRow } from './outpatient-suggestion-row.tsx'
import { DoctorDraftEditorScope, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import type { PrescriptionDraftLine } from './prescription-draft-storage.ts'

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
    onSubmit: () => void
    pending: boolean
  }
}

type PrescriptionClinicalCatalog = Extract<
  ClinicalCatalog,
  { prescriptionConclusionSupported: true }
>
type PrescriptionMedicationCatalogItem = PrescriptionClinicalCatalog['medications'][number]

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
  const prescription = state?.prescription
  const noMedicationConclusion = state?.noMedication
  const hasActivePrescription = prescription !== undefined && !['withdrawn', 'returned'].includes(prescription.status)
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
  const [composerOpen, setComposerOpen] = useState(false)
  const [composerEditRowId, setComposerEditRowId] = useState<string>()
  const [composerRevision, resetComposerRevision] = useClinicalEditRevision(controller, composerOpen && (composerEditRowId ?? 'add'))
  const [pageInsertTarget, setPageInsertTarget] = useState<MedicationPackageInsertTarget | null>(null)
  const [deleteDraftOpen, setDeleteDraftOpen] = useState(false)
  const recordListRef = useRef<HTMLElement>(null)

  const referenceProductCache = useRef<Map<string, ReferenceMedicationCatalogItem>>(new Map())
  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const knownReferenceProducts = new Map(referenceProductCache.current)
  for (const product of referenceSearch.data?.items ?? []) knownReferenceProducts.set(product.id, product)
  const referenceIds = [...adoptedItems.map(item => item.catalogItemId), ...safeRxDrafts.flatMap(draft => {
    const item = parseAgentPrescriptionItem(draft)
    return item === undefined ? [] : [item.catalogItemId]
  })].filter(id => !catalogById.has(id))
  const resolvedReferences = useReferenceMedicationProducts(referenceIds, knownReferenceProducts)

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

  const canEditDraft = !readOnly && noMedicationConclusion === undefined
    && !hasActivePrescription && mode === 'prescription'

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

  const canCombineWithCurrentItems = (
    candidate: PrescriptionMedicationCatalogItem,
    ignoredRowId?: string,
    list: readonly PrescriptionGroupItem[] = adoptedItems,
  ) => list.every((item) => {
    if (item.rowId === ignoredRowId || item.catalogItemId === candidate.id) return true
    const selected = catalogById.get(item.catalogItemId)
    return selected?.safety && candidate.safety
      ? !medicationCombinationConflict(selected.safety.pharmacologyClasses, candidate.safety.pharmacologyClasses)
      : selected?.allowedCombinationIds.includes(candidate.id) === true
        && candidate.allowedCombinationIds.includes(item.catalogItemId)
  })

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
    const promise = runEdits(edits, { automatic: !confirmRetry, expectedRev: confirmRetry ? controller?.changeset?.rev ?? 0 : snapshot.revision }).then(ok => {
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
      ? Math.min(90, Math.round(fields.courseDays))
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

  const upsertMedication = async (selection: MedicationCatalogSelection, fields: MedicationComposerFields, editRowId?: string): Promise<boolean> => {
    if (!canEditDraft || mutationPending) return false
    const catalogItemId = selection.kind === 'reference' ? selection.product.id : selection.medication.id
    if (selection.kind === 'reference') {
      referenceProductCache.current.set(selection.product.id, selection.product)
    }
    const others = editRowId === undefined
      ? adoptedItems
      : adoptedItems.filter(item => item.rowId !== editRowId)
    if (editRowId === undefined && adoptedItems.length >= 8) return false
    if (others.some(item => item.catalogItemId === catalogItemId)) return false
    const isRef = selection.kind === 'reference'
    if (others.some(item => !catalogById.has(item.catalogItemId) !== isRef)) {
      return false
    }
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
    const saved = await runEdits(edits, { expectedRev: composerRevision })
    resetComposerRevision()
    return saved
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
    if (adoptedItems.some(item => !catalogById.has(item.catalogItemId))) {
      return { addedCount: 0, error: messages.prescriptionIssueReason_mixedCatalogSources, reviewCount: 0 }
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
    for (const entry of draft.items) {
      const candidate = entry.candidate
      if (candidate?.kind !== 'medication' || !candidate.outpatient) continue
      if (entry.disposition === 'needs-review') {
        reviewCount += 1
        continue
      }
      if (working.some(item => item.catalogItemId === candidate.catalogItemId)) continue
      const catalogItem = catalogById.get(candidate.catalogItemId)
      if (working.length >= 8 || (catalogItem && !canCombineWithCurrentItems(catalogItem, undefined, working))) {
        continue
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

    return { addedCount, removedCount, reviewCount }
  }

  const draftLinesForComposer = useMemo<PrescriptionDraftLine[]>(() => adoptedItems.map((item) => {
    const refProd = lookupReferenceProduct(item.catalogItemId)
    return {
      key: item.rowId,
      catalogItemId: item.catalogItemId,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      routeCode: item.routeCode,
      courseDays: item.courseDays ?? null,
      quantity: item.quantity,
      ...(item.instructions === undefined ? {} : { instructions: item.instructions }),
      ...(refProd === undefined ? {} : { referenceProduct: refProd }),
    }
  }), [adoptedItems, referenceSearch.data?.items, resolvedReferences.products])

  const composerExcludedIds = useMemo(() => new Set(
    adoptedItems.flatMap(item => (item.rowId === composerEditRowId ? [] : [item.catalogItemId])),
  ), [adoptedItems, composerEditRowId])

  const composerLockedSource = useMemo<'local' | 'reference' | undefined>(() => {
    const others = adoptedItems.filter(item => item.rowId !== composerEditRowId)
    if (others.length === 0) return undefined
    return others.some(item => !catalogById.has(item.catalogItemId))
      ? 'reference'
      : 'local'
  }, [adoptedItems, catalogById, composerEditRowId])

  const composerLocalCatalog = useMemo(() => {
    if (composerLockedSource === 'reference') return catalog
    return catalog.filter(candidate => (
      composerEditRowId === undefined
        ? !composerExcludedIds.has(candidate.id) && canCombineWithCurrentItems(candidate)
        : candidate.id === adoptedItems.find(item => item.rowId === composerEditRowId)?.catalogItemId
          || (!composerExcludedIds.has(candidate.id) && canCombineWithCurrentItems(candidate, composerEditRowId))
    ))
  }, [adoptedItems, catalog, composerEditRowId, composerExcludedIds, composerLockedSource])

  const composerTarget = useMemo<MedicationComposerTarget | undefined>(() => {
    if (composerEditRowId === undefined) return undefined
    const item = adoptedItems.find(entry => entry.rowId === composerEditRowId)
    if (item === undefined) return undefined
    const fields: MedicationComposerFields = {
      courseDays: item.courseDays ?? null,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      ...(item.instructions ? { instructions: item.instructions } : {}),
      quantity: item.quantity,
      routeCode: item.routeCode,
    }
    const refProd = lookupReferenceProduct(item.catalogItemId)
    if (refProd !== undefined && !catalogById.has(item.catalogItemId)) {
      return { key: item.rowId, fields, selection: { kind: 'reference', product: refProd } }
    }
    const medication = catalogById.get(item.catalogItemId)
    if (medication === undefined) return undefined
    return { key: item.rowId, fields, selection: { kind: 'local', medication } }
  }, [adoptedItems, catalogById, composerEditRowId, resolvedReferences.products])

  const visibleRecords = prescription?.items ?? []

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
    return { label, summary, refProd }
  }

  const conclusionModeControl = readOnly || noMedicationConclusion !== undefined || hasActivePrescription ? null : (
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
      <ToggleGroupItem value="no-medication">{messages.noMedicationMode}</ToggleGroupItem>
    </ToggleGroup>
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
      <p className="text-xs text-muted-foreground">
        {zh
          ? '已纳入待签批变更：确认本次就诊无需用药，不生成药品医嘱或处方。请在底部签批栏完成签批。'
          : 'Staged in pending changeset: confirm no medication is needed for this visit in the bottom sign bar.'}
      </p>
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
      {readOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} requiresDefinitiveDiagnosis={needsConfirmation} />}
    </section>
  )

  const draftEntrySection = !canEditDraft ? null : (
    <section aria-label={zh ? '填写处方' : 'Enter prescription'} className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h4 className="text-sm font-medium">{zh ? `处方草稿 ${adoptedItems.length} 味` : `Prescription draft · ${adoptedItems.length}`}</h4>
        <span className="flex-1" />
        <Button
          data-agent-catalog-trigger="medication"
          disabled={mutationPending || adoptedItems.length >= 8}
          onClick={() => {
            setComposerEditRowId(undefined)
            setComposerOpen(true)
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon data-icon="inline-start" />
          {zh ? '添加药品' : 'Add medication'}
        </Button>
        <OrderSetSelectorBar
          className="order-last basis-full"
          collapsible
          disabled={!canEditDraft || mutationPending}
          itemKinds={['medication']}
          locale={locale}
          onApply={handleApplyOrderSet}
          target={{ caseId: detail.caseId, scope: 'outpatient' }}
        />
        {adoptedItems.length > 0 ? (
          <Button data-agent-responsibility=""
            disabled={mutationPending}
            onClick={() => setDeleteDraftOpen(true)}
            size="sm"
            type="button"
            variant="ghost"
          >
            <Trash2Icon aria-hidden="true" data-icon="inline-start" />
            {messages.deletePrescriptionDraft}
          </Button>
        ) : null}
      </div>
      <DoctorDraftEditorScope
        id={composerEditRowId === undefined ? undefined : adoptedItems.find(item => item.rowId === composerEditRowId)?.catalogItemId}
        open={composerOpen}
      >
        {commit => (
          <MedicationComposerDialog
            atCapacity={adoptedItems.length >= 8}
            disabled={mutationPending}
            draftItems={draftLinesForComposer}
            errorMessage={editError === null ? null : getWorkspaceErrorMessage(editError, messages)}
            excludedIds={composerExcludedIds}
            localCatalog={composerLocalCatalog}
            locale={locale}
            lockedSource={composerLockedSource}
            onConfirm={async (selection, fields) => {
              const id = selection.kind === 'reference' ? selection.product.id : selection.medication.id
              const previous = composerEditRowId === undefined
                ? undefined
                : adoptedItems.find(item => item.rowId === composerEditRowId)
              const accepted = await upsertMedication(selection, fields, composerEditRowId)
              if (!accepted) return false
              commit()
              if (previous?.catalogItemId !== id) dismissDraftItem(id)
              return true
            }}
            onOpenChange={(open) => {
              if (!open) commit()
              setComposerOpen(open)
            }}
            open={composerOpen}
            pendingItems={openInsert => (
              <section aria-label={zh ? '处方待签批清单' : 'Pending prescription'} className="flex flex-col gap-2 border-b p-4">
                <p className="text-sm font-medium">
                  {zh ? `待签批 ${adoptedItems.length} 项` : `${adoptedItems.length} pending`}
                </p>
                {adoptedItems.length > 0 ? (
                  <Button data-agent-responsibility="" disabled={mutationPending} onClick={() => setDeleteDraftOpen(true)} size="sm" type="button" variant="ghost">
                    {messages.deletePrescriptionDraft}
                  </Button>
                ) : null}
                {adoptedItems.map((item) => {
                  const { label, summary, refProd } = formatMedicationRowSummary(item)
                  return (
                    <div className="flex min-w-0 items-start justify-between gap-2 text-sm" key={item.rowId}>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <Button data-agent-responsibility=""
                          aria-label={`${zh ? '编辑待签批药品' : 'Edit pending medicine'} ${label}`}
                          className="h-auto min-w-0 justify-start whitespace-normal text-left"
                          disabled={mutationPending || !catalogById.has(item.catalogItemId) && lookupReferenceProduct(item.catalogItemId) === undefined}
                          onClick={() => setComposerEditRowId(item.rowId)}
                          type="button"
                          variant="ghost"
                        >
                          {label}
                        </Button>
                        <p className="break-words px-2.5 text-xs text-muted-foreground">{summary}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <MedicationInsertTriggerButton
                          locale={locale}
                          onOpen={() => openInsert(insertTargetFor(item.catalogItemId, refProd))}
                        />
                        <Button data-agent-responsibility=""
                          aria-label={`${zh ? '移除待签批药品' : 'Remove pending medicine'} ${label}`}
                          disabled={mutationPending}
                          onClick={() => {
                            removeMedicationRow(item.rowId)
                            if (composerEditRowId === item.rowId) setComposerEditRowId(undefined)
                          }}
                          type="button"
                          variant="ghost"
                        >
                          {zh ? '移除' : 'Remove'}
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </section>
            )}
            search={referenceSearch}
            target={composerTarget}
          />
        )}
      </DoctorDraftEditorScope>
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
  const pendingPrescriptionSection = mode !== 'prescription' || noMedicationConclusion !== undefined
    || (hasActivePrescription && expiredRemovals.length === 0 && adoptedItems.length === 0 && agentAddRxRows.length === 0) ? null : (
    <section aria-label={zh ? '待签批处方清单' : 'Pending prescription items'} className="flex min-w-0 flex-col gap-2.5">
      {resolvedReferences.error === null ? null : <Alert variant="destructive"><AlertDescription>{zh ? '药品资料读取失败，请重试后核对。' : 'Medication details could not be loaded.'}<Button type="button" size="xs" variant="outline" onClick={resolvedReferences.retry}>{zh ? '重试读取药品资料' : 'Retry medication details'}</Button></AlertDescription></Alert>}
      {rejectedIndicationCount === 0 ? null : (
        <Alert variant="destructive">
          <AlertDescription>{zh ? `${rejectedIndicationCount} 味药不能开具` : `${rejectedIndicationCount} medications cannot be issued`}</AlertDescription>
        </Alert>
      )}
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

      {expiredRemovals.length === 0 && adoptedItems.length === 0 && agentAddRxRows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {zh ? '暂无待签批处方药品，添加药品后请在底部签批栏统一签批。' : 'No pending prescription medications.'}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {expiredRemovals.map(draft => (
            <CommittedRowRemoval
              key={draft.draftId} draft={draft} locale={locale} disabled={readOnly}
              pending={mutationPending} onDismiss={draftId => rxGroup && controller?.dismissDraft(rxGroup.groupId, draftId)}
            />
          ))}
          {adoptedRowIssues.map(({ item, issues }) => {
            const { label, summary, refProd } = formatMedicationRowSummary(item)
            const removeDraft = removeDraftByRowId.get(item.rowId)
            const hasIndicationError = issues.some(issue => issue.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED')
            return (
              <InlineDraftListRow
                actions={
                  <div className="flex items-center gap-1">
                    <MedicationInsertTriggerButton
                      locale={locale}
                      onOpen={() => setPageInsertTarget(insertTargetFor(item.catalogItemId, refProd))}
                    />
                    {!readOnly && canEditDraft && removeDraft === undefined ? (
                      <>
                        <Button
                          aria-label={`${zh ? '编辑' : 'Edit'} ${label}`}
                          disabled={mutationPending || !catalogById.has(item.catalogItemId) && lookupReferenceProduct(item.catalogItemId) === undefined}
                          onClick={() => {
                            setComposerEditRowId(item.rowId)
                            setComposerOpen(true)
                          }}
                          size="xs"
                          type="button"
                          variant={hasIndicationError ? 'outline' : 'ghost'}
                        >
                          {zh ? '编辑' : 'Edit'}
                        </Button>
                        <Button
                          agentResponsibility
                          aria-label={`${zh ? '移除' : 'Remove'} ${label}`}
                          disabled={mutationPending}
                          onClick={() => removeMedicationRow(item.rowId)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {zh ? '移除' : 'Remove'}
                        </Button>
                      </>
                    ) : null}
                  </div>
                }
                disabled={readOnly}
                fieldPath={`prescription.items[${item.rowId}]`}
                issues={issues}
                key={item.rowId}
                locale={locale}
                draft={removeDraft}
                mode={removeDraft === undefined ? 'adopted' : 'agent-remove'}
                onAdopt={
                  removeDraft === undefined || rxGroup === undefined
                    ? undefined
                    : confirmStale => controller?.adoptMutation.mutate({
                        scope: 'entry',
                        groupId: rxGroup.groupId,
                        draftId: removeDraft.draftId,
                        ...(confirmStale ? { confirmStale: true } : {}),
                      })
                }
                onDismiss={
                  removeDraft === undefined
                    ? undefined
                    : () => rxGroup && controller?.dismissDraft(rxGroup.groupId, removeDraft.draftId)
                }
                pending={mutationPending}
                rowLabel={label}
                stale={removeDraft?.stale ?? false}
              >
                <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                  <span className="font-medium text-foreground break-words">{label}</span>
                  <span className="text-xs text-muted-foreground break-words">{summary}</span>
                  <OrderSetRiskNotes catalogItemId={item.catalogItemId} locale={locale} risks={risks} />
                  <ListRowFieldDrafts group={rxGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={rxPreviewGroup} />
                </div>
              </InlineDraftListRow>
            )
          })}

          {agentRowIssues.map(({ draft, item, issues }) => {
            const { label, summary, refProd } = formatMedicationRowSummary(item)
            return (
              <InlineDraftListRow
                actions={
                  <MedicationInsertTriggerButton
                    locale={locale}
                    onOpen={() => setPageInsertTarget(insertTargetFor(item.catalogItemId, refProd))}
                  />
                }
                disabled={readOnly}
                fieldPath={draft.fieldPath}
                issues={issues}
                key={draft.draftId}
                locale={locale}
                draft={draft}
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
            )
          })}
        </div>
      )}
      {readOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} requiresDefinitiveDiagnosis={needsConfirmation} />}
    </section>
  )

  const issuedSummary = prescription === undefined ? null : (
    <div className="flex flex-col gap-3">
      {readOnly || !hasActivePrescription ? null : (
        <DoctorRecordReviewNotice
          authoredAt={prescription.authoredAt}
          caseId={detail.caseId}
          locale={locale}
          onReview={() => {
            recordListRef.current?.scrollIntoView({ block: 'nearest' })
            recordListRef.current?.focus()
          }}
        />
      )}
      {/* 终态收敛为一行：状态徽章为主行，编号、时间与条目说明为辅，撤回动作就近；进度条继续承载发放链路。 */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2" data-prescription-status="">
        <Badge className="shrink-0 gap-1" variant={prescription.status === 'returned' ? 'warning' : prescription.status === 'withdrawn' ? 'outline' : 'secondary'}>
          {prescription.status === 'withdrawn'
            ? <RotateCcwIcon aria-hidden="true" className="size-3" />
            : <PillIcon aria-hidden="true" className="size-3" />}
          {prescriptionStatusLabel(prescription.status, messages)}
        </Badge>
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {messages.prescriptionNumber} {prescription.number} · {formatClinicalDateTime(prescription.authoredAt, locale)}
          {prescription.authoredByName === undefined ? null : ` · ${zh ? '开方医生' : 'Prescribed by'} ${prescription.authoredByName}`}
          {prescription.status === 'withdrawn'
            ? prescription.withdrawal === undefined ? null : ` · ${formatClinicalDateTime(prescription.withdrawal.withdrawnAt, locale)}`
            : ` · ${zh ? `${prescription.items.length} 味药` : `${prescription.items.length} medications`}`}
        </p>
        {canNavigateToRecordRevision && prescription.status !== 'withdrawn' ? (
          <Button
            className="h-auto max-w-full whitespace-normal py-1 text-left"
            onClick={() => onReviseRecord?.(`已开具门诊处方（${prescription.number}，共 ${prescription.items.length} 项药品）。`)}
            size="sm"
            type="button"
            variant="outline"
          >
            {zh ? '补充病历评估/处置/随访' : 'Update clinical record'}
          </Button>
        ) : null}
        {allowWithdrawal && (prescription.status === 'signed' || prescription.status === 'paid') ? (
          <AlertDialog pending={actions.withdraw.pending}>
            <AlertDialogTrigger render={<Button size="sm" type="button" variant="outline" />}>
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
                  <dd className="mt-1 font-medium">{prescription.number}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{messages.prescriptionStatus}</dt>
                  <dd className="mt-1 font-medium">{prescriptionStatusLabel(prescription.status, messages)}</dd>
                </div>
              </dl>
              <AlertDialogFooter>
                <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
                <AlertDialogAction
                  data-agent-confirm={messages.confirmWithdrawal}
                  disabled={actions.withdraw.pending}
                  onClick={actions.withdraw.onSubmit}
                >
                  <RotateCcwIcon data-icon="inline-start" />{messages.confirmWithdrawal}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : null}
      </div>
      {!hasActivePrescription ? (
        <p className="text-xs text-muted-foreground">
          {zh ? '原处方明细保留，已支付记录不会自动退款。' : 'Original prescription details are retained. Payments are not automatically refunded.'}
        </p>
      ) : prescription.items.length > 0 && prescription.items.every(item => item.referenceProduct !== undefined) ? (
        <p className="text-xs text-muted-foreground">
          {zh ? '电子外延处方已开具，不在本院收费或药房发药。' : 'External electronic prescription issued; not billed or dispensed at this hospital.'}
        </p>
      ) : (
        <ol aria-label={zh ? '处方进度' : 'Prescription progress'} className="grid min-w-0 grid-cols-3 gap-3 text-xs">
          {(['signed', 'paid', 'dispensed'] as const).map((status, index) => {
            const completed = ['signed', 'paid', 'dispensed'].indexOf(prescription.status) >= index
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
                {status === 'signed' ? <span>{formatClinicalDateTime(prescription.authoredAt, locale)}</span> : null}
                {completed ? null : <span>{zh ? '待完成' : 'Pending'}</span>}
              </li>
            )
          })}
        </ol>
      )}
      {!allowWithdrawal || actions.withdraw.error === null ? null : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(actions.withdraw.error, messages)}
          title={getWorkspaceErrorTitle(actions.withdraw.error, messages, messages.operationFailed)}
        />
      )}
    </div>
  )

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
            {adoptedItems.map(item => {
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
                    setComposerEditRowId(undefined)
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
      </div>
      {noMedGroup && !hasActivePrescription && noMedicationConclusion === undefined ? decisionDrafts.map(draft => (
        <OutpatientSuggestionRow
          key={draft.draftId}
          draft={draft}
          action={zh ? '采用' : 'Adopt'}
          locale={locale}
          issues={draft.precheck.issues}
          disabled={readOnly}
          pending={mutationPending}
          onAdopt={confirmStale => controller?.adoptMutation.mutate({
            scope: 'entry', groupId: noMedGroup.groupId, draftId: draft.draftId,
            ...(confirmStale ? { confirmStale: true } : {}),
          })}
          onDismiss={() => controller?.dismissDraft(noMedGroup.groupId, draft.draftId)}
        >
          {zh ? '建议：' : 'Suggested: '}{messages.noMedicationMode}
        </OutpatientSuggestionRow>
      )) : null}

      {editError === null || composerOpen || (directDisallowedCatalogIds.size > 0 && rejectedIndicationCount > 0) ? null : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(editError, messages)}
          title={getWorkspaceErrorTitle(editError, messages, messages.operationFailed)}
        />
      )}

      <DoctorOrderWorkspace
        details={null}
        entry={readOnly || noMedicationConclusion !== undefined ? null : (
          <div className="flex min-w-0 flex-col gap-3 empty:hidden">
            {mode === 'prescription' ? draftEntrySection : noMedicationPanel}
          </div>
        )}
        hasRecords={prescription !== undefined}
        pending={pendingPrescriptionSection}
        records={prescription === undefined ? null : (
          <div className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3">
            {issuedSummary}
            <section ref={recordListRef} tabIndex={-1} aria-label={zh ? '药品列表' : 'Medication list'} className="flex min-w-0 flex-col gap-3 outline-none">
              {visibleRecords.length === 0 ? null : (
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
                      {visibleRecords.map((item) => {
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
              {readOnly || !hasActivePrescription ? null : <p className="text-xs text-muted-foreground">{zh ? '要改药先撤回处方。' : 'Withdraw the prescription before changing medications.'}</p>}
            </section>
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
                <AlertDialogTrigger render={<Button size="sm" type="button" variant="outline" disabled={withdrawNone.pending} />}>
                  <RotateCcwIcon data-icon="inline-start" />{messages.timeline_noMedicationWithdrawn}
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{zh ? '确认撤回无需用药' : 'Withdraw no-medication conclusion?'}</AlertDialogTitle>
                    <AlertDialogDescription>{messages.authoredAt} · {formatClinicalDateTime(noMedicationConclusion.authoredAt, locale)}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
                    <AlertDialogAction data-agent-confirm={messages.timeline_noMedicationWithdrawn}
                      disabled={withdrawNone.pending} onClick={() => withdrawNone.onSubmit(noMedicationConclusion.id)}>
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

      {withdrawNone?.error && <ErrorAlert title={messages.operationFailed} message={getWorkspaceErrorMessage(withdrawNone.error, messages)} />}
      {state?.noMedicationHistory?.map(item => item.withdrawal && (
        <p key={item.id} className="text-sm text-muted-foreground">
          <span>{zh ? '无需用药 · 已撤回' : 'No medication · Withdrawn'}</span> · {formatClinicalDateTime(item.withdrawal.withdrawnAt, locale)}
        </p>
      ))}
      {state?.prescriptionHistory?.map(item => item.id !== prescription?.id && (
        <details key={item.id} className="text-sm">
          <summary className="cursor-pointer">{item.number} · {prescriptionStatusLabel(item.status, messages)} · {formatClinicalDateTime(item.withdrawal?.withdrawnAt ?? item.authoredAt, locale)}</summary>
          {item.items.map(drug => <p key={drug.medicationRequestId} className="mt-1 text-muted-foreground">
            {drug.display} · {drug.doseText} · {formatMedicationFrequency(drug.frequencyCode, locale)} · {formatMedicationRoute(drug.routeCode, locale)} · {drug.courseDays} {messages.days} · {messages.quantity} {drug.quantity}
          </p>)}
        </details>
      ))}
      <MedicationPackageInsertSheet showDisclaimer={false} locale={locale} onClose={() => setPageInsertTarget(null)} target={pageInsertTarget} />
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
