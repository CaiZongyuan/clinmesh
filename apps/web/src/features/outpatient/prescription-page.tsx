import { deriveReferenceMedicationRoutes, formatMedicationFrequency, formatMedicationRoute, medicationCombinationConflict, medicationIndicationMatches, medicationRegimenDoseAllowed, medicationQuantityAllowed, medicationRouteAllowed } from '@clinmesh/core/medication-safety'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { DoctorRecommendationSuggestion } from '@clinmesh/contracts/doctor-recommendations'
import type {
  ClinicalCatalog,
  DoctorCaseDetail,
  PrescriptionDraftItem,
} from '@clinmesh/contracts/his'
import { prescriptionDraftContentSchema } from '@clinmesh/contracts/his'
import type { ReferenceMedicationCatalogItem, ReferenceMedicationProduct } from '@clinmesh/contracts/reference-data'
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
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
import { useEffect, useMemo, useRef, useState } from 'react'
import { ClinicalQualityBanner, extractClinicalQualityError } from '../cds/index.ts'
import { orderSetExcludedIds, OrderSetRiskNotes, OrderSetSelectorBar, useOrderSetRisks } from '../pharmacy/index.ts'
import {
  getPrescriptionIssueErrorMessage,
  getWorkspaceErrorMessage,
  getWorkspaceErrorTitle,
} from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { OutpatientOrderGateGuidance, resolveOutpatientOrderPrerequisiteGate, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import {
  MedicationComposerDialog,
  medicationComposerInvalidFields,
  localMedicationInsertTarget,
  referenceProductInsertTarget,
  resolveMedicationDisplayMeta,
  type MedicationCatalogSelection,
  type MedicationComposerFields,
  type MedicationComposerTarget,
  type ReferenceCatalogSearches,
} from './catalog-picker-dialogs.tsx'
import {
  MedicationInsertTriggerButton,
  MedicationPackageInsertSheet,
  type MedicationPackageInsertTarget,
} from '../pharmacy/index.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { useClinicalSuggestionsBridgeStore } from '../../shell/clinical-suggestions-bridge.ts'
import { DoctorDraftEditorScope, DoctorDraftItem, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'
import { useDoctorPreparation } from './doctor-preparation-state.tsx'
import { DoctorRecommendationsPanel, type ManualPreparedItem, type PreparationDraft } from './doctor-recommendations.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import { useAutosave } from '../../shell/use-autosave.ts'
import { prescriptionChangedEditorKeys, usePrescriptionComposerDraft, usePrescriptionDraft, type PrescriptionDraftLine } from './prescription-draft-storage.ts'
import { PrescriptionHistory } from './prescription-history.tsx'
import { PendingEditorChangesNotice } from './pending-editor-changes.tsx'
import { syncOrderSetPrefs, useInvestigationConfirmationIntent, useInvestigationPreferences } from './investigation-draft-storage.ts'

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
  withdrawNoMedication?: {
    error: Error | null
    onSubmit: () => void
    pending: boolean
  } | undefined
}

type PrescriptionClinicalCatalog = Extract<
  ClinicalCatalog,
  { prescriptionConclusionSupported: true }
>
type PrescriptionMedicationCatalogItem = PrescriptionClinicalCatalog['medications'][number]

function createPrescriptionDraftLine(
  medication: PrescriptionMedicationCatalogItem,
  key: string,
): PrescriptionDraftLine {
  return {
    catalogItemId: medication.id,
    courseDays: medication.defaultCourseDays,
    doseText: medication.defaultDoseText,
    frequencyCode: medication.defaultFrequencyCode,
    key,
    quantity: medication.defaultQuantity,
    routeCode: medication.defaultRouteCode,
  }
}

function createReferencePrescriptionDraftLine(
  product: ReferenceMedicationCatalogItem,
  key: string = globalThis.crypto.randomUUID(),
): PrescriptionDraftLine {
  return {
    catalogItemId: product.id,
    courseDays: 3,
    doseText: '',
    frequencyCode: '',
    key,
    quantity: 1,
    referenceProduct: product,
    routeCode: product.defaultRouteCode,
  }
}

export function PrescriptionPage({
  actions,
  allowWithdrawal,
  catalog,
  detail,
  elementId,
  locale,
  messages,
  onReviseRecord,
  orderGate,
  readOnly,
  recommendationRevision,
  recommendationScope,
  referenceSearch,
}: {
  actions: PrescriptionPageActions
  allowWithdrawal: boolean
  catalog: PrescriptionClinicalCatalog['medications']
  detail: DoctorCaseDetail
  elementId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onReviseRecord?: ((summaryLine: string) => void) | undefined
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  readOnly: boolean
  recommendationRevision?: string
  recommendationScope?: string
  referenceSearch: ReferenceCatalogSearches['medications']
}): React.JSX.Element {
  const dismissDraftItem = useDoctorDraftItemEdit()
  const latestSignedDoc = (detail.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
  const signedRecordNeedsDispositionOrFollowUp = latestSignedDoc !== undefined
    && (
      latestSignedDoc.content.disposition.trim().length < 2
      || latestSignedDoc.content.followUp.trim().length < 2
    )
  const canNavigateToRecordRevision = !readOnly
    && signedRecordNeedsDispositionOrFollowUp
    && onReviseRecord !== undefined

  const preparationSubmitting = useDoctorPreparation()?.submitting('prescription') ?? false
  const operationPending = actions.saveDraft.pending || actions.issue.pending || actions.deleteDraft.pending || actions.confirmNoMedication.pending || actions.withdrawNoMedication?.pending === true || preparationSubmitting
  const state = detail.medicationConclusion
  const prescription = state?.prescription
  const noMedicationConclusion = state?.noMedication
  const hasActivePrescription = prescription !== undefined && prescription.status !== 'withdrawn'
  const draftScope = JSON.stringify([recommendationScope, detail.caseId, detail.encounter.id, 'prescription'])
  const risks = useOrderSetRisks({ caseId: detail.caseId, scope: 'outpatient' }, recommendationScope)
  const privateDraft = usePrescriptionDraft(draftScope,
    (state?.draft?.items ?? []).map(item => ({ ...item, key: `saved:${item.catalogItemId}` })),
    noMedicationConclusion === undefined ? 'prescription' : 'no-medication')
  const { dirty, items, mode } = privateDraft.value
  const effectiveOrderGate = resolveOutpatientOrderPrerequisiteGate(
    detail,
    orderGate?.onNavigateSection,
    mode === 'prescription' ? 'prescription' : 'orders',
  )
  const composerDraft = usePrescriptionComposerDraft(draftScope, items)
  const composerRevision = JSON.stringify([composerDraft.value, composerDraft.editors])
  const pendingEditorKeys = new Set(prescriptionChangedEditorKeys(items, composerDraft.editors))
  const pendingEditorChanges = pendingEditorKeys.size > 0
  const pendingEditorMessage = locale === 'zh-CN' ? '有未保存用药编辑，请保存修改后再确认。' : 'Save the pending medicine edits before confirming.'
  const preferences = useInvestigationPreferences(draftScope)
  const originalIntent = useInvestigationConfirmationIntent(draftScope, { caseId: detail.caseId, kind: 'prescription', encounterId: detail.encounter.id })
  const recoveryPending = originalIntent.value !== null || originalIntent.failed
  const pending = operationPending || recoveryPending || privateDraft.failed || composerDraft.failed || preferences.failed
  const setMode = (mode: 'prescription' | 'no-medication') => privateDraft.save(previous => ({ ...previous, mode }))
  const setDirty = (dirty: boolean) => privateDraft.save(previous => ({ ...previous, dirty }))
  const setItems = (update: PrescriptionDraftLine[] | ((previous: PrescriptionDraftLine[]) => PrescriptionDraftLine[])) => {
    const next = typeof update === 'function' ? update(currentItems.current) : update
    if (!privateDraft.save(previous => ({ ...previous, items: next }))) return false
    currentItems.current = next
    return composerDraft.rebaseEditors(next)
  }
  const canEditDraft = !readOnly && noMedicationConclusion === undefined
    && !hasActivePrescription && mode === 'prescription'
  const [composerOpen, setComposerOpen] = useState(false)
  const [composerEditIndex, setComposerEditIndex] = useState<number>()
  const [editorSaveError, setEditorSaveError] = useState<string>()
  const [editorValidationFocus, setEditorValidationFocus] = useState<{ key: string; field: keyof MedicationComposerFields | 'catalogItemId'; revision: number }>()
  const editorValidationRevision = useRef(0)
  const [pageInsertTarget, setPageInsertTarget] = useState<MedicationPackageInsertTarget | null>(null)
  const [clearPrivateDraftOpen, setClearPrivateDraftOpen] = useState(false)
  const [clearPrivateDraftFailed, setClearPrivateDraftFailed] = useState(false)
  const [draftDeletionActive, setDraftDeletionActive] = useState(false)
  const [retainedDeletion, setRetainedDeletion] = useState<{ caseId: string; draftVersion: number }>()
  const [noMedicationOpen, setNoMedicationOpen] = useState(false)
  const [recordSearch, setRecordSearch] = useState('')
  const recordSearchRef = useRef<HTMLInputElement>(null)
  const recordTerms = recordSearch.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const visibleRecords = (prescription?.items ?? []).filter(item => {
    const text = [item.display, item.catalogItemId, item.referenceProduct?.manufacturer, item.referenceProduct?.packageDescription].join(' ').toLocaleLowerCase()
    return recordTerms.every(term => text.includes(term))
  })
  const currentItems = useRef(items)
  currentItems.current = items
  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const confirmedDiagnosisEntries = useMemo(
    () => (detail.diagnosis?.confirmation?.entries ?? []).filter(entry => entry.verificationStatus === 'confirmed'),
    [detail.diagnosis?.confirmation?.entries],
  )
  const hasConfirmedPrimaryDiagnosis = useMemo(
    () => confirmedDiagnosisEntries.some(entry => entry.role === 'primary'),
    [confirmedDiagnosisEntries],
  )
  const confirmedDiagnosisCodes = useMemo(
    () => confirmedDiagnosisEntries.map(entry => entry.code).filter(code => code.trim().length > 0),
    [confirmedDiagnosisEntries],
  )
  const indicationMismatchReason = (candidate: ClinicalCatalog['medications'][number]): string | undefined => {
    if (!hasConfirmedPrimaryDiagnosis || candidate.safety === undefined) return undefined
    if (medicationIndicationMatches(candidate.safety.indicationPrefixes, confirmedDiagnosisCodes)) return undefined
    const label = locale === 'zh-CN' ? candidate.nameZh : candidate.nameEn
    const confirmedText = confirmedDiagnosisCodes.join(locale === 'zh-CN' ? '、' : ', ')
    const prefixesText = candidate.safety.indicationPrefixes.join(locale === 'zh-CN' ? '、' : ', ')
    return locale === 'zh-CN'
      ? `「${label}」超出当前已确认诊断（${confirmedText || '无编码'}）的本院目录适应证范围（允许前缀：${prefixesText}），请调整诊断或移除／更换此药。`
      : `${label} is outside the catalog indication scope for the confirmed diagnosis (${confirmedText || 'none'}; allowed ICD-10 prefixes: ${prefixesText}). Update the diagnosis or replace this medication.`
  }
  const insertTargetFor = (item: { catalogItemId: string; referenceProduct?: ReferenceMedicationProduct | undefined }): MedicationPackageInsertTarget => {
    if (item.referenceProduct !== undefined) return referenceProductInsertTarget(item.referenceProduct)
    const entry = catalogById.get(item.catalogItemId)
    return entry !== undefined ? localMedicationInsertTarget(entry, locale) : { title: item.catalogItemId }
  }
  const submittedItems = items.map(({ key: _key, instructions, ...item }) => ({
    ...item,
    ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
  }))
  const draftValidation = prescriptionDraftContentSchema.safeParse({ items: submittedItems })
  const currentRevision = JSON.stringify(draftValidation.success ? draftValidation.data.items : submittedItems)
  useEffect(() => {
    if (actions.saveDraft.success && actions.saveDraft.savedRevision === currentRevision) {
      setDirty(false)
    }
  }, [actions.saveDraft.savedRevision, actions.saveDraft.success, currentRevision])
  // 当正式处方或无需用药结论已落库（例如通过 AI 一键确认卡片签发）且服务端处方草稿已清空时，
  // 自动清理浏览器本地残留草稿与未提交编辑，防止后台自动保存或误操作触发 PRESCRIPTION_ALREADY_ISSUED 报错。
  const activePrescriptionId = hasActivePrescription ? prescription.id : undefined
  const noMedicationAt = noMedicationConclusion?.authoredAt
  const prevConclusionRef = useRef<{ caseId: string; activePrescriptionId: string | undefined; noMedicationAt: string | undefined }>({
    caseId: detail.caseId,
    activePrescriptionId,
    noMedicationAt,
  })
  useEffect(() => {
    const prev = prevConclusionRef.current
    prevConclusionRef.current = { caseId: detail.caseId, activePrescriptionId, noMedicationAt }
    const newlyConcluded = prev.caseId === detail.caseId && (
      (activePrescriptionId !== undefined && activePrescriptionId !== prev.activePrescriptionId)
      || (noMedicationAt !== undefined && noMedicationAt !== prev.noMedicationAt)
    )
    if (newlyConcluded && state?.draft === undefined && (items.length > 0 || dirty)) {
      setItems([])
      setDirty(false)
      composerDraft.clear()
      preferences.save(previous => ({
        ...previous,
        edits: Object.fromEntries(Object.entries(previous.edits).filter(([, edit]) => !edit.formOwned)),
      }))
    }
    // 撤回“无需用药”结论后自动切回开具处方模式，方便医生直接重新选药开方。
    if (!readOnly && prev.caseId === detail.caseId && prev.noMedicationAt !== undefined && noMedicationAt === undefined) {
      setMode('prescription')
    }
  }, [activePrescriptionId, detail.caseId, dirty, items.length, noMedicationAt, readOnly, state?.draft])
  const deletedCaseId = actions.deleteDraft.data?.caseId
  const deletedDraftVersion = actions.deleteDraft.data?.draftVersion
  const draftDeletionRef = useRef<({
    revision: string
    removedCatalogItemIds: readonly string[]
  } & ({ clearComposer: false } | { clearComposer: true; composerRevision: string })) | undefined>(undefined)
  const handledDeletionRef = useRef<{ caseId: string; draftVersion: number } | undefined>(undefined)
  const wasDeletePendingRef = useRef(false)
  useEffect(() => {
    setDraftDeletionActive(false)
    wasDeletePendingRef.current = false
    draftDeletionRef.current = undefined
  }, [detail.caseId])
  useEffect(() => {
    if (actions.deleteDraft.pending) {
      wasDeletePendingRef.current = true
      return
    }
    if (actions.deleteDraft.error !== null) {
      wasDeletePendingRef.current = false
      setDraftDeletionActive(false)
      draftDeletionRef.current = undefined
      return
    }
    if (wasDeletePendingRef.current) {
      wasDeletePendingRef.current = false
      setDraftDeletionActive(false)
    }
  }, [actions.deleteDraft.error, actions.deleteDraft.pending])
  useEffect(() => {
    if (deletedCaseId !== detail.caseId || deletedDraftVersion === undefined) return
    if (handledDeletionRef.current?.caseId === deletedCaseId && handledDeletionRef.current.draftVersion === deletedDraftVersion) return
    handledDeletionRef.current = { caseId: deletedCaseId, draftVersion: deletedDraftVersion }
    setDraftDeletionActive(false)
    const deletion = draftDeletionRef.current
    draftDeletionRef.current = undefined
    const newerDraft = (state?.draftVersion ?? 0) > deletedDraftVersion || (dirty && deletion?.revision !== currentRevision)
    const newerComposer = deletion === undefined
      ? (pendingEditorChanges || composerDraft.value !== null)
      : deletion.clearComposer && deletion.composerRevision !== composerRevision
    if (newerDraft || newerComposer) {
      if (items.length > 0) {
        privateDraft.save(previous => ({ ...previous, items }))
      }
      if (deletion?.clearComposer) {
        setClearPrivateDraftOpen(false)
        setRetainedDeletion({ caseId: deletedCaseId, draftVersion: deletedDraftVersion })
      }
      return
    }
    if (!setItems([])) { setClearPrivateDraftFailed(true); return }
    setDirty(false)
    if (deletion?.clearComposer && !composerDraft.clear()) { setClearPrivateDraftFailed(true); return }
    if (!preferences.save(previous => ({ ...previous, edits: Object.fromEntries(Object.entries(previous.edits).filter(([, edit]) => !edit.formOwned)) }))) {
      setClearPrivateDraftFailed(true); return
    }
    if (deletion !== undefined && deletion.removedCatalogItemIds.length > 0) {
      const bridge = useClinicalSuggestionsBridgeStore.getState()
      for (const removedId of deletion.removedCatalogItemIds) {
        bridge.notifyCenterDraftRemoved(detail.caseId, { domain: 'prescription', catalogItemId: removedId })
      }
    }
    setRetainedDeletion(undefined)
    setComposerEditIndex(undefined)
    setClearPrivateDraftOpen(false)
  }, [composerDraft.value, composerRevision, currentRevision, deletedCaseId, deletedDraftVersion, detail.caseId, dirty, pendingEditorChanges, state?.draftVersion])
  const usedCatalogItemIds = new Set(items.map(item => item.catalogItemId))
  const canCombineWithCurrentItems = (
    candidate: PrescriptionMedicationCatalogItem,
    ignoredIndex?: number,
    list: readonly PrescriptionDraftLine[] = items,
  ) => list.every((item, index) => {
    if (index === ignoredIndex || item.catalogItemId === candidate.id) return true
    const selected = catalogById.get(item.catalogItemId)
    return selected?.safety && candidate.safety ? !medicationCombinationConflict(selected.safety.pharmacologyClasses, candidate.safety.pharmacologyClasses) : selected?.allowedCombinationIds.includes(candidate.id) === true
      && candidate.allowedCombinationIds.includes(item.catalogItemId)
  })
  const isRecommendationAvailable = (suggestion: DoctorRecommendationSuggestion) => {
    if (!canEditDraft || suggestion.kind !== 'prescription' || items.length >= 8
      || actions.issue.pending || actions.confirmNoMedication.pending || actions.deleteDraft.pending
      || usedCatalogItemIds.has(suggestion.catalogItemId)) return false
    const medication = catalogById.get(suggestion.catalogItemId)
    return medication !== undefined && canCombineWithCurrentItems(medication)
      && indicationMismatchReason(medication) === undefined
      && (suggestion.doseText === null || medicationRegimenDoseAllowed(medication, suggestion.doseText, suggestion.frequencyCode ?? medication.defaultFrequencyCode))
      && (suggestion.frequencyCode === null || medication.allowedFrequencyCodes.includes(suggestion.frequencyCode))
      && (suggestion.routeCode === null || medicationRouteAllowed(medication.allowedRouteCodes, suggestion.routeCode))
      && (suggestion.courseDays === null || medication.allowedCourseDays.includes(suggestion.courseDays))
      && (suggestion.quantity === null || medicationQuantityAllowed(medication, suggestion.quantity, suggestion.courseDays ?? 30, suggestion.frequencyCode ?? medication.defaultFrequencyCode))
  }
  const medicationLine = (
    selection: MedicationCatalogSelection,
    key: string = globalThis.crypto.randomUUID(),
  ) => selection.kind === 'reference'
      ? createReferencePrescriptionDraftLine(selection.product, key)
      : createPrescriptionDraftLine(selection.medication, key)
  const addMedication = (selection: MedicationCatalogSelection, fields?: MedicationComposerFields) => {
    if (!canEditDraft || pending) return false
    const line = { ...medicationLine(selection), ...fields }
    const previous = currentItems.current
    if (previous.length >= 8 || previous.some(item => item.catalogItemId === line.catalogItemId
      || (item.referenceProduct !== undefined) !== (line.referenceProduct !== undefined))) return false
    if (selection.kind === 'local' && !canCombineWithCurrentItems(selection.medication)) return false
    const next = [...previous, line]
    if (!privateDraft.save(previous => ({ ...previous, items: next, dirty: true }))) return false
    currentItems.current = next
    return true
  }
  const replaceMedication = (index: number, selection: MedicationCatalogSelection, fields?: MedicationComposerFields) => {
    if (!canEditDraft || pending || currentItems.current[index] === undefined) return false
    const id = selection.kind === 'local' ? selection.medication.id : selection.product.id
    if (currentItems.current.some((item, itemIndex) => itemIndex !== index && (item.catalogItemId === id
      || (item.referenceProduct !== undefined) !== (selection.kind === 'reference')))) return false
    if (selection.kind === 'local' && !canCombineWithCurrentItems(selection.medication, index)) return false
    if (!setItems(current => current.map((item, itemIndex) => (
      itemIndex === index ? { ...medicationLine(selection, item.key), ...fields } : item
    )))) return false
    setDirty(true)
    return true
  }
  const changePreparedItem = ({ value }: ManualPreparedItem) => {
    if (value.kind !== 'prescription' || !canEditDraft || pending) return false
    const previousIndex = items.findIndex(item => item.catalogItemId === value.catalogItemId)
    if (previousIndex === -1 && items.length >= 8) return false
    const isReference = value.referenceProduct !== undefined
    if (items.some((item, index) => index !== previousIndex && (item.referenceProduct !== undefined) !== isReference)) {
      return false
    }
    if (!isReference) {
      const candidate = catalogById.get(value.catalogItemId)
      if (candidate === undefined || !canCombineWithCurrentItems(candidate, previousIndex === -1 ? undefined : previousIndex)) {
        return false
      }
    }
    if (!setItems(current => {
      const previous = current.find(item => item.catalogItemId === value.catalogItemId)
      const resolvedReferenceProduct: ReferenceMedicationCatalogItem | undefined = value.referenceProduct === undefined
        ? undefined
        : value.referenceProduct.defaultRouteCode !== undefined && value.referenceProduct.allowedRouteCodes !== undefined
          ? { ...value.referenceProduct, defaultRouteCode: value.referenceProduct.defaultRouteCode, allowedRouteCodes: value.referenceProduct.allowedRouteCodes }
          : { ...value.referenceProduct, ...deriveReferenceMedicationRoutes(value.referenceProduct) }
      const line: PrescriptionDraftLine = {
        catalogItemId: value.catalogItemId, key: previous?.key ?? globalThis.crypto.randomUUID(),
        courseDays: value.courseDays, doseText: value.doseText ?? '', frequencyCode: value.frequencyCode ?? '', routeCode: value.routeCode ?? '', quantity: value.quantity,
        ...(value.instructions?.trim() ? { instructions: value.instructions.trim() } : {}),
        ...(resolvedReferenceProduct === undefined ? {} : { referenceProduct: resolvedReferenceProduct }),
      }
      return previous === undefined ? [...current, line] : current.map(item => item.key === previous.key ? line : item)
    })) return false
    setDirty(true)
    return true
  }
  const manualPreparedUnavailableReason = (value: PreparationDraft): string | undefined => {
    if (value.kind !== 'prescription') return undefined
    if (!canEditDraft || actions.issue.pending || actions.confirmNoMedication.pending || actions.deleteDraft.pending) {
      return messages.recommendationRequestTargetUnavailable
    }
    const previousIndex = items.findIndex(item => item.catalogItemId === value.catalogItemId)
    const referenceProduct = value.referenceProduct
    const isReference = referenceProduct !== undefined
    if (items.some((item, index) => index !== previousIndex && (item.referenceProduct !== undefined) !== isReference)) {
      return messages.prescriptionIssueReason_mixedCatalogSources
    }
    if (referenceProduct !== undefined) {
      const allowedRoutes = referenceProduct.allowedRouteCodes ?? deriveReferenceMedicationRoutes(referenceProduct).allowedRouteCodes
      return value.routeCode !== null && !medicationRouteAllowed(allowedRoutes, value.routeCode)
        ? messages.recommendationRequestTargetUnavailable
        : undefined
    }
    const candidate = catalogById.get(value.catalogItemId)
    if (
      candidate === undefined
      || !canCombineWithCurrentItems(candidate, previousIndex === -1 ? undefined : previousIndex)
      || (value.doseText !== null && !medicationRegimenDoseAllowed(candidate, value.doseText, value.frequencyCode ?? candidate.defaultFrequencyCode))
      || (value.frequencyCode !== null && !candidate.allowedFrequencyCodes.includes(value.frequencyCode))
      || (value.routeCode !== null && !medicationRouteAllowed(candidate.allowedRouteCodes, value.routeCode))
      || (value.courseDays !== null && !candidate.allowedCourseDays.includes(value.courseDays))
      || (value.quantity !== null && !medicationQuantityAllowed(candidate, value.quantity, value.courseDays ?? 30, value.frequencyCode ?? candidate.defaultFrequencyCode))
    ) {
      return messages.recommendationRequestTargetUnavailable
    }
    return indicationMismatchReason(candidate)
  }
  const removeMedication = (catalogItemId: string) => {
    if (!canEditDraft || pending) return
    const remaining = items.filter(item => item.catalogItemId !== catalogItemId)
    if (remaining.length === 0 && state?.draft !== undefined) {
      draftDeletionRef.current = {
        revision: currentRevision,
        clearComposer: false,
        removedCatalogItemIds: [catalogItemId],
      }
      setDraftDeletionActive(true)
      actions.deleteDraft.onSubmit()
      return
    }
    if (!setItems(remaining)) return
    setDirty(remaining.length > 0)
    useClinicalSuggestionsBridgeStore.getState().notifyCenterDraftRemoved(detail.caseId, {
      domain: 'prescription',
      catalogItemId,
    })
  }
  const removePreparedItem = (value: PreparationDraft) => {
    if (value.kind === 'prescription') removeMedication(value.catalogItemId)
  }
  const consumePreparedItems = (values: PreparationDraft[]) => {
    const remaining = items.filter(item => !values.some(value => value.kind === 'prescription'
      && value.catalogItemId === item.catalogItemId && value.doseText === item.doseText
      && value.frequencyCode === item.frequencyCode && value.routeCode === item.routeCode && value.courseDays === item.courseDays && value.quantity === item.quantity
      && (value.instructions?.trim() ?? '') === (item.instructions?.trim() ?? '')))
    if (remaining.length === items.length) return
    if (!setItems(remaining)) return false
    setDirty(remaining.length > 0)
  }
  const canAddMedication = items.length < 8
  const locateEditor = (key: string, field?: keyof MedicationComposerFields | 'catalogItemId') => {
    const index = currentItems.current.findIndex(item => item.key === key)
    if (index < 0) return
    setComposerEditIndex(index)
    setEditorValidationFocus(field === undefined ? undefined : { key, field, revision: ++editorValidationRevision.current })
    setComposerOpen(true)
  }
  const pendingEditorItems = items.filter(item => pendingEditorKeys.has(item.key)).map(item => ({
    id: item.key,
    label: item.referenceProduct?.genericName ?? catalogById.get(item.catalogItemId)?.[locale === 'zh-CN' ? 'nameZh' : 'nameEn'] ?? item.catalogItemId,
  }))
  const saveAllEditorChanges = () => {
    if (!canEditDraft || pending || !pendingEditorChanges) return
    const next = currentItems.current.map(item => {
      const editor = pendingEditorKeys.has(item.key) ? composerDraft.editors[item.key] : undefined
      return editor === undefined ? item : {
        key: item.key, catalogItemId: editor.catalogItemId, ...editor.fields,
        doseText: editor.fields.doseText.trim(), frequencyCode: editor.fields.frequencyCode.trim(), routeCode: editor.fields.routeCode.trim(),
        ...(editor.fields.instructions?.trim() ? { instructions: editor.fields.instructions.trim() } : { instructions: undefined }),
        ...(editor.referenceProduct === undefined ? {} : { referenceProduct: editor.referenceProduct }),
      }
    })
    const reject = (key: string, message: string, field: keyof MedicationComposerFields | 'catalogItemId') => {
      setEditorSaveError(message)
      locateEditor(key, field)
    }
    for (const item of next) {
      const medication = catalogById.get(item.catalogItemId)
      const selection: MedicationCatalogSelection | undefined = item.referenceProduct !== undefined
        ? { kind: 'reference', product: item.referenceProduct }
        : medication === undefined ? undefined : { kind: 'local', medication }
      if (selection === undefined) {
        reject(item.key, messages.recommendationRequestTargetUnavailable, 'catalogItemId')
        return
      }
      const invalidFields = medicationComposerInvalidFields(selection, item)
      if (invalidFields.size > 0) {
        reject(item.key, locale === 'zh-CN' ? '存在未完成的药品信息，请修正标记字段后保存全部修改。' : 'Correct the marked medicine fields before saving all changes.', [...invalidFields][0] ?? 'catalogItemId')
        return
      }
    }
    for (const [index, item] of next.entries()) {
      for (const other of next.slice(index + 1)) {
        const changed = pendingEditorKeys.has(item.key) ? item : pendingEditorKeys.has(other.key) ? other : item
        if (item.catalogItemId === other.catalogItemId) {
          reject(changed.key, locale === 'zh-CN' ? '同一药品不能重复加入处方，请核对修改。' : 'A medicine cannot appear twice. Review the changes.', 'catalogItemId')
          return
        }
        if ((item.referenceProduct !== undefined) !== (other.referenceProduct !== undefined)) {
          reject(changed.key, messages.prescriptionIssueReason_mixedCatalogSources, 'catalogItemId')
          return
        }
        const medication = catalogById.get(item.catalogItemId)
        if (item.referenceProduct === undefined && medication !== undefined && !canCombineWithCurrentItems(medication, undefined, [other])) {
          reject(changed.key, messages.recommendationRequestTargetUnavailable, 'catalogItemId')
          return
        }
      }
    }
    const validation = prescriptionDraftContentSchema.safeParse({ items: next.map(({ key: _key, ...item }) => item) })
    if (!validation.success) {
      const issue = validation.error.issues.find(issue => {
        const item = typeof issue.path[1] === 'number' ? next[issue.path[1]] : undefined
        return issue.path[0] === 'items' && item !== undefined && pendingEditorKeys.has(item.key)
      }) ?? validation.error.issues[0]
      const invalidItem = typeof issue?.path[1] === 'number' ? next[issue.path[1]] : undefined
      const changed = invalidItem !== undefined && pendingEditorKeys.has(invalidItem.key) ? invalidItem : next.find(item => pendingEditorKeys.has(item.key))
      const field = issue?.path[2]
      if (changed !== undefined) reject(changed.key, locale === 'zh-CN' ? '存在未完成的药品信息，请修正标记字段后保存全部修改。' : 'Correct the marked medicine fields before saving all changes.',
        field === 'doseText' || field === 'frequencyCode' || field === 'routeCode' || field === 'courseDays' || field === 'quantity' || field === 'instructions' ? field : 'catalogItemId')
      return
    }
    if (!privateDraft.save(previous => ({ ...previous, items: next, dirty: true }))) return
    currentItems.current = next
    if (!composerDraft.rebaseEditors(next)) return
    for (const item of next.filter(item => pendingEditorKeys.has(item.key))) dismissDraftItem(item.catalogItemId)
    setEditorSaveError(undefined)
    setComposerOpen(false)
  }
  const pendingEditorNotice = <>
    <PendingEditorChangesNotice disabled={pending || !canEditDraft} items={pendingEditorItems} kind="prescription" locale={locale} onLocate={id => locateEditor(id)} onSave={saveAllEditorChanges} />
    {editorSaveError === undefined || !pendingEditorChanges ? null : <p className="text-sm text-destructive" role="alert">{editorSaveError}</p>}
  </>
  const invalidDraft = !draftValidation.success
  const saveCurrentDraft = () => {
    if (canEditDraft && !pending && draftValidation.success) actions.saveDraft.onSubmit(draftValidation.data.items)
  }
  useAutosave({
    delayMs: 800,
    enabled: canEditDraft && dirty && !invalidDraft && !pending && !draftDeletionActive,
    onSave: saveCurrentDraft,
    revision: `${state?.draftVersion ?? 0}:${currentRevision}`,
  })
  const draftSaveFeedback = (
    <div className="flex flex-wrap items-center gap-2">
      <p aria-live="polite" className="text-xs text-muted-foreground">
        {actions.saveDraft.error !== null
          ? messages.autosaveFailed
          : actions.saveDraft.pending
            ? messages.autosaveSaving
            : dirty
              ? messages.autosavePending
              : state?.draft === undefined ? '' : messages.autosaveSaved}
      </p>
      {actions.saveDraft.error === null ? null : (
        <Button disabled={invalidDraft || pending} onClick={saveCurrentDraft} size="sm" type="button" variant="outline">
          {locale === 'zh-CN' ? '重试保存' : 'Retry save'}
        </Button>
      )}
    </div>
  )

  // 自动保存状态跟随表单，清空操作与集中保存位于待开处方区。
  const deletionReceiptVisible = actions.deleteDraft.data !== undefined
    && actions.deleteDraft.data.caseId === detail.caseId
    && state?.draft === undefined
    && state?.draftVersion === actions.deleteDraft.data.draftVersion
  const clearDraftControl = !canEditDraft || (items.length === 0 && state?.draft === undefined
    && composerDraft.value === null && !privateDraft.failed && !composerDraft.failed && !preferences.failed) ? null : (
    <Button disabled={operationPending || recoveryPending} onClick={() => setClearPrivateDraftOpen(true)} size="sm" type="button" variant="ghost">
      <Trash2Icon data-icon="inline-start" />{locale === 'zh-CN' ? '清空草稿' : 'Clear draft'}
    </Button>
  )
  const conclusionModeControl = readOnly || noMedicationConclusion !== undefined || hasActivePrescription ? null : (
    <Field className="min-w-0 flex-wrap items-center justify-between gap-2" orientation="horizontal">
      <FieldLabel className="shrink-0 text-xs text-muted-foreground" id="medication-conclusion-mode-label">{messages.medicationConclusionMode}</FieldLabel>
      <ToggleGroup
        className="max-w-full flex-wrap"
        data-view-switch=""
        disabled={pending}
        aria-labelledby="medication-conclusion-mode-label"
        onValueChange={value => {
          const selectedMode = value[0]
          if (selectedMode === 'prescription' || selectedMode === 'no-medication') {
            setMode(selectedMode)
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
    </Field>
  )
  const draftTools = canEditDraft
    && (dirty || state?.draft !== undefined || actions.saveDraft.error !== null || deletionReceiptVisible) ? (
    <div className="flex min-w-0 flex-col gap-2 border-t pt-3" data-draft-tools="">
      {draftSaveFeedback}
      {deletionReceiptVisible ? (
        <Alert>
          <CheckIcon aria-hidden="true" />
          <AlertTitle>{messages.prescriptionDraftDeleted}</AlertTitle>
          {retainedDeletion?.caseId === detail.caseId && retainedDeletion.draftVersion === deletedDraftVersion ? (
            <AlertDescription>{locale === 'zh-CN' ? '已保留确认清空后新增或修改的输入。' : 'Input added or changed after you confirmed clearing was kept.'}</AlertDescription>
          ) : null}
        </Alert>
      ) : null}
    </div>
  ) : null

  // 无需用药结论在左主列内呈现：结论方式切换后直接替换目录+表单卡，不空置栏位、不再另起整页横条。
  const noMedicationPanel = readOnly || noMedicationConclusion !== undefined || mode !== 'no-medication' ? null : (
    <section aria-label={messages.confirmNoMedication} className="flex min-w-0 flex-col gap-3 rounded-lg border p-4">
      <Alert>
        <CheckIcon aria-hidden="true" />
        <AlertTitle>{messages.confirmNoMedication}</AlertTitle>
        <AlertDescription>
          {locale === 'zh-CN' ? '记录本次就诊无需用药，不生成药品医嘱或处方。' : 'Record that no medication is needed for this encounter. No medication orders or prescription will be created.'}
          {items.length === 0 ? null : (locale === 'zh-CN' ? '现有未开具草稿将同时清除。' : 'The existing unissued draft will also be cleared.')}
        </AlertDescription>
      </Alert>
      {draftSaveFeedback}
      <div className="flex flex-wrap items-center gap-2">
        <AlertDialog pending={actions.confirmNoMedication.pending} onOpenChange={setNoMedicationOpen} open={noMedicationOpen}>
          <AlertDialogTrigger render={<Button
            className="self-start"
            data-unavailable={effectiveOrderGate.blocked || dirty || actions.confirmNoMedication.pending || actions.deleteDraft.pending || actions.issue.pending || actions.saveDraft.pending ? '' : undefined}
            disabled={effectiveOrderGate.blocked || dirty || actions.confirmNoMedication.pending || actions.deleteDraft.pending || actions.issue.pending || actions.saveDraft.pending}
            type="button"
            variant="outline"
          />}>
            <CheckIcon data-icon="inline-start" />{messages.confirmNoMedication}
          </AlertDialogTrigger>
          <AlertDialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto">
            <AlertDialogHeader>
              <AlertDialogTitle>{messages.confirmNoMedication}</AlertDialogTitle>
              <AlertDialogDescription>
                {locale === 'zh-CN' ? '记录本次就诊无需用药，不生成药品医嘱或处方。' : 'Record that no medication is needed for this encounter. No medication orders or prescription will be created.'}
                {items.length === 0 ? null : (locale === 'zh-CN' ? '现有未开具草稿将同时清除。' : 'The existing unissued draft will also be cleared.')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <p className="break-words text-sm font-medium">{detail.patient.name}</p>
            {items.length === 0 ? null : (
              <ul className="flex flex-col gap-2 text-sm">
                {items.map(item => {
                  const medication = catalogById.get(item.catalogItemId)
                  const { unit } = resolveMedicationDisplayMeta(item, medication)
                  return (
                    <li className="flex flex-wrap justify-between gap-2" key={item.key}><DoctorDraftItem id={item.catalogItemId}><div className="flex min-w-0 items-center gap-1 pr-14">
                      <span className="break-words">{item.referenceProduct?.genericName
                        ?? (locale === 'zh-CN' ? medication?.nameZh : medication?.nameEn)
                        ?? item.catalogItemId}</span>
                      <span className="text-muted-foreground">{messages.quantity} {item.quantity}{unit ? ` ${unit}` : ''}</span>
                    </div></DoctorDraftItem></li>
                  )
                })}
              </ul>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
              <AlertDialogCancel data-agent-confirm={messages.confirmNoMedication} disabled={effectiveOrderGate.blocked || dirty || actions.confirmNoMedication.pending || actions.deleteDraft.pending || actions.issue.pending || actions.saveDraft.pending} onClick={() => {
                setNoMedicationOpen(false)
                queueMicrotask(actions.confirmNoMedication.onSubmit)
              }} variant="default">
                <CheckIcon data-icon="inline-start" />{messages.confirmNoMedication}
              </AlertDialogCancel>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <OutpatientOrderGateGuidance gate={effectiveOrderGate} locale={locale} />
      </div>
      {actions.confirmNoMedication.error === null ? null : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(actions.confirmNoMedication.error, messages)}
          title={getWorkspaceErrorTitle(actions.confirmNoMedication.error, messages, messages.operationFailed)}
        />
      )}
    </section>
  )

  // 目录连续加入后保留打开，待开清单仍由页面唯一拥有。
  const composerExcludedIds = useMemo(() => new Set(
    items.flatMap((item, index) => (index === composerEditIndex ? [] : [item.catalogItemId])),
  ), [composerEditIndex, items])
  const composerLockedSource = useMemo<'local' | 'reference' | undefined>(() => {
    const otherItems = items.filter((_, index) => index !== composerEditIndex)
    if (otherItems.length === 0) return undefined
    return otherItems.some(item => item.referenceProduct !== undefined) ? 'reference' : 'local'
  }, [composerEditIndex, items])
  const composerLocalCatalog = useMemo(() => {
    if (composerLockedSource === 'reference') return catalog
    return catalog.filter(candidate => (
      composerEditIndex === undefined
        ? !composerExcludedIds.has(candidate.id) && canCombineWithCurrentItems(candidate)
        : candidate.id === items[composerEditIndex]?.catalogItemId
        || (!composerExcludedIds.has(candidate.id) && canCombineWithCurrentItems(candidate, composerEditIndex))
    ))
  }, [catalog, composerEditIndex, composerExcludedIds, composerLockedSource, items])
  const composerTarget = useMemo<MedicationComposerTarget | undefined>(() => {
    const item = composerEditIndex === undefined ? undefined : items[composerEditIndex]
    if (item === undefined) return undefined
    const fields: MedicationComposerFields = {
      courseDays: item.courseDays,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      ...(item.instructions ? { instructions: item.instructions } : {}),
      quantity: item.quantity,
      routeCode: item.routeCode,
    }
    if (item.referenceProduct !== undefined) {
      return {
        key: item.key,
        fields,
        selection: { kind: 'reference', product: item.referenceProduct },
      }
    }
    const medication = catalogById.get(item.catalogItemId)
    if (medication === undefined) return undefined
    return {
      key: item.key,
      fields,
      selection: { kind: 'local', medication },
    }
  }, [catalogById, composerEditIndex, items])
  const draftEntrySection = (
    <section aria-label={locale === 'zh-CN' ? '填写处方' : 'Enter prescription'} className="flex min-w-0 flex-col gap-3">
      {hasActivePrescription ? <p className="text-xs text-muted-foreground">{locale === 'zh-CN'
        ? '本次就诊已有有效处方；如需调整，请先按处方状态撤回。未开具项目仍保留在下方。'
        : 'This encounter has an active prescription. Withdraw it according to its status before adjusting. Unissued items remain below.'}</p> : null}
      {canEditDraft ? (
        <>
          <OrderSetSelectorBar
            disabled={!canEditDraft || pending}
            itemKinds={['medication']}
            locale={locale}
            onApply={draft => {
              risks.setTemplateId(draft.template.id)
              if (currentItems.current.some(r => r.referenceProduct !== undefined)) {
                return { addedCount: 0, error: messages.prescriptionIssueReason_mixedCatalogSources, reviewCount: 0 }
              }
              const ex = orderSetExcludedIds(draft, 'medication')
              const next = currentItems.current.filter(r => !ex.has(r.catalogItemId))
              const removedCount = currentItems.current.length - next.length
              const ready = new Set<string>()
              const review = new Set<string>()
              let addedCount = 0
              let reviewCount = 0
              for (const i of draft.items) {
                const c = i.candidate
                if (c?.kind !== 'medication' || !c.outpatient) continue
                if (!next.some(r => r.catalogItemId === c.catalogItemId)) {
                  const entry = catalogById.get(c.catalogItemId)
                  if (next.length >= 8 || (entry && !canCombineWithCurrentItems(entry, undefined, next))) continue
                  next.push({ catalogItemId: c.catalogItemId, courseDays: c.outpatient.courseDays, doseText: c.doseText, frequencyCode: c.frequencyCode, ...(c.instructionsZh ? { instructions: c.instructionsZh } : {}), key: globalThis.crypto.randomUUID(), quantity: c.outpatient.quantity, routeCode: c.routeCode })
                  addedCount += 1
                }
                if (i.disposition === 'needs-review') { review.add(c.catalogItemId); reviewCount += 1 }
                else ready.add(c.catalogItemId)
              }
              if (addedCount > 0 || removedCount > 0) {
                const removedIds = currentItems.current
                  .filter(r => !next.some(item => item.catalogItemId === r.catalogItemId))
                  .map(r => r.catalogItemId)
                if (!next.length && state?.draft !== undefined) {
                  draftDeletionRef.current = {
                    revision: currentRevision,
                    clearComposer: false,
                    removedCatalogItemIds: removedIds,
                  }
                  setDraftDeletionActive(true)
                  actions.deleteDraft.onSubmit()
                } else {
                  if (!setItems(next)) {
                    return { addedCount: 0, error: locale === 'zh-CN' ? '处方待开清单保存失败，请检查浏览器存储后重试。' : 'Could not save prescription draft.', reviewCount: 0 }
                  }
                  setDirty(next.length > 0)
                  if (removedIds.length > 0) {
                    const bridge = useClinicalSuggestionsBridgeStore.getState()
                    for (const removedId of removedIds) {
                      bridge.notifyCenterDraftRemoved(detail.caseId, { domain: 'prescription', catalogItemId: removedId })
                    }
                  }
                }
              }
              syncOrderSetPrefs(preferences, 'prescription', ready, review)
              return { addedCount, removedCount, reviewCount }
            }}
            target={{ caseId: detail.caseId, scope: 'outpatient' }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button data-agent-catalog-trigger="medication" className="data-disabled:pointer-events-none data-disabled:opacity-50" disabled={pending || !canAddMedication} focusableWhenDisabled={actions.saveDraft.pending}
              onClick={() => { setComposerEditIndex(undefined); setComposerOpen(true) }} size="sm" type="button" variant="outline">
              <PlusIcon data-icon="inline-start" />{locale === 'zh-CN' ? '添加药品' : 'Add medication'}
            </Button>
            <p className="text-xs text-muted-foreground">{locale === 'zh-CN'
              ? `最多 8 条 · 当前 ${items.length} 条`
              : `Up to 8 · ${items.length} added`}</p>
          </div>
          {privateDraft.failed || composerDraft.failed ? <ErrorAlert title={messages.operationFailed} message={locale === 'zh-CN' ? '处方草稿无法读取或保存，已停止新开具。请确认清空草稿后再试。' : 'The prescription draft cannot be read or saved. Confirm discarding it before issuing.'} /> : null}
          {items.length > 0 && invalidDraft ? (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{locale === 'zh-CN' ? '存在未完成的药品信息，点击对应条目补全后才能开具。' : 'Some medication orders are incomplete. Open them to finish before issuing.'}</AlertTitle>
            </Alert>
          ) : null}
          {draftTools}
          <DoctorDraftEditorScope id={composerEditIndex === undefined ? undefined : items[composerEditIndex]?.catalogItemId} open={composerOpen}>{commit => <MedicationComposerDialog
            atCapacity={!canAddMedication}
            draftItems={items}
            draftScope={draftScope}
            disabled={pending}
            excludedIds={composerExcludedIds}
            localCatalog={composerLocalCatalog}
            locale={locale}
            lockedSource={composerLockedSource}
            onConfirm={(selection, fields) => {
              const id = selection.kind === 'reference' ? selection.product.id : selection.medication.id
              const previous = composerEditIndex === undefined ? undefined : items[composerEditIndex]
              const accepted = composerEditIndex === undefined ? addMedication(selection, fields) : replaceMedication(composerEditIndex, selection, fields)
              if (!accepted) return false
              commit()
              if (previous?.catalogItemId !== id) dismissDraftItem(id)
              return true
            }}
            pendingItems={openInsert => <section aria-label={locale === 'zh-CN' ? '处方待开清单' : 'Pending prescription'} className="flex flex-col gap-2 border-b p-4">
              {pendingEditorNotice}
              <p className="text-sm font-medium">{locale === 'zh-CN' ? `待开具 ${items.length} 项` : `${items.length} pending`}</p>
              {items.length >= 8 ? <p className="text-xs text-muted-foreground">{locale === 'zh-CN' ? '已达 8 项上限，可编辑或移除已加药品。' : 'Eight-item limit reached. Edit or remove an added medicine.'}</p> : null}
              {clearDraftControl}
              {items.map(item => {
                const catalogEntry = catalogById.get(item.catalogItemId)
                const label = item.referenceProduct?.genericName ?? catalogEntry?.[locale === 'zh-CN' ? 'nameZh' : 'nameEn'] ?? item.catalogItemId
                const { specText, unit } = resolveMedicationDisplayMeta(item, catalogEntry)
                const parsedRoute = medicationRouteSchema.safeParse(item.routeCode)
                const checkSummary = [
                  specText || undefined,
                  item.doseText ? `${locale === 'zh-CN' ? '单次 ' : 'Dose '}${item.doseText}` : (locale === 'zh-CN' ? '剂量待填' : 'Dose pending'),
                  item.frequencyCode ? formatMedicationFrequency(item.frequencyCode, locale) : (locale === 'zh-CN' ? '频次待填' : 'Frequency pending'),
                  parsedRoute.success ? formatMedicationRoute(parsedRoute.data, locale) : (item.routeCode ? item.routeCode : (locale === 'zh-CN' ? '给药途径待选' : 'Route pending')),
                  item.courseDays !== null ? `${item.courseDays} ${messages.days}` : (locale === 'zh-CN' ? '疗程待填' : 'Course pending'),
                  item.quantity !== null
                    ? (unit ? `${item.quantity} ${unit}` : `${messages.quantity} ${item.quantity}`)
                    : (locale === 'zh-CN' ? '数量待填' : 'Quantity pending'),
                ].filter(Boolean).join(' · ')
                return <div className="flex min-w-0 items-start justify-between gap-2 text-sm" key={item.key}>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Button aria-label={`${locale === 'zh-CN' ? '编辑待开药品' : 'Edit pending medicine'} ${label}`} className="h-auto min-w-0 justify-start whitespace-normal text-left" disabled={pending} onClick={() => locateEditor(item.key)} type="button" variant="ghost">{label}</Button>
                    <p className="break-words px-2.5 text-xs text-muted-foreground">{checkSummary}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {pendingEditorKeys.has(item.key) ? <Badge variant="warning">{locale === 'zh-CN' ? '未保存' : 'Unsaved'}</Badge> : null}
                    <MedicationInsertTriggerButton locale={locale} onOpen={() => openInsert(insertTargetFor(item))} />
                    <Button aria-label={`${locale === 'zh-CN' ? '移除待开药品' : 'Remove pending medicine'} ${label}`} disabled={pending} onClick={() => { removeMedication(item.catalogItemId); setComposerEditIndex(undefined) }} type="button" variant="ghost">{locale === 'zh-CN' ? '移除' : 'Remove'}</Button>
                  </div>
                </div>
              })}
            </section>}
            onOpenChange={open => { if (!open) commit(); setComposerOpen(open) }}
            open={composerOpen}
            search={referenceSearch}
            target={composerTarget}
            validationFocus={editorValidationFocus?.key === composerTarget?.key ? editorValidationFocus : undefined}
          />}</DoctorDraftEditorScope>
        </>
      ) : null}
    </section>
  )

  const issuedSummary = prescription === undefined ? null : (
    <div className="flex flex-col gap-3">
      {readOnly || prescription.status === 'withdrawn' ? null : <DoctorRecordReviewNotice caseId={detail.caseId}
        authoredAt={prescription.authoredAt} locale={locale} onReview={() => {
          setRecordSearch('')
          requestAnimationFrame(() => { recordSearchRef.current?.scrollIntoView({ block: 'nearest' }); recordSearchRef.current?.focus() })
        }} />}
      {/* 终态收敛为一行：状态徽章为主行，编号、时间与条目说明为辅，撤回动作就近；进度条继续承载发放链路。 */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2" data-prescription-status="">
        <Badge className="shrink-0 gap-1" variant={prescription.status === 'withdrawn' ? 'outline' : 'secondary'}>
          {prescription.status === 'withdrawn' ? <RotateCcwIcon aria-hidden="true" className="size-3" /> : <PillIcon aria-hidden="true" className="size-3" />}
          {prescriptionStatusLabel(prescription.status, messages)}
        </Badge>
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {messages.prescriptionNumber} {prescription.number} · {formatClinicalDateTime(prescription.authoredAt, locale)}
          {prescription.authoredByName === undefined ? null : ` · ${locale === 'zh-CN' ? '开方医生' : 'Prescribed by'} ${prescription.authoredByName}`}
          {prescription.status === 'withdrawn'
            ? prescription.withdrawal === undefined ? null : ` · ${formatClinicalDateTime(prescription.withdrawal.withdrawnAt, locale)}`
            : ` · ${locale === 'zh-CN' ? `${prescription.items.length} 条药品医嘱 · 已开具处方不可直接编辑` : `${prescription.items.length} medication orders · Issued prescriptions are read only`}`}
        </p>
        {canNavigateToRecordRevision && prescription.status !== 'withdrawn' ? (
          <Button
            className="h-auto max-w-full whitespace-normal py-1 text-left"
            onClick={() => onReviseRecord?.(`已开具门诊处方（${prescription.number}，共 ${prescription.items.length} 项药品）。`)}
            size="sm"
            type="button"
            variant="outline"
          >
            {locale === 'zh-CN' ? '补充病历评估/处置/随访' : 'Update clinical record'}
          </Button>
        ) : null}
        {allowWithdrawal
          && (prescription.status === 'signed' || prescription.status === 'paid') ? (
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
                  <dd className="mt-1 font-medium">
                    {prescriptionStatusLabel(prescription.status, messages)}
                  </dd>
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
      {prescription.status === 'withdrawn' ? (
        <p className="text-xs text-muted-foreground">
          {locale === 'zh-CN'
            ? '原处方明细保留，已支付记录不会自动退款；就诊进行中可重新编辑并开具新处方，或改选「无需用药」。'
            : 'Original prescription details are retained. Payments are not automatically refunded. While the encounter is in progress, you may edit and issue a new prescription or confirm no medication.'}
        </p>
      ) : prescription.items.length > 0 && prescription.items.every(item => item.referenceProduct !== undefined) ? (
        <p className="text-xs text-muted-foreground">
          {locale === 'zh-CN' ? '电子外延处方已开具，不在本院收费或药房发药。' : 'External electronic prescription issued; not billed or dispensed at this hospital.'}
        </p>
      ) : (
        <ol aria-label={locale === 'zh-CN' ? '处方进度' : 'Prescription progress'} className="grid min-w-0 grid-cols-3 gap-3 text-xs">
          {(['signed', 'paid', 'dispensed'] as const).map((status, index) => {
            const completed = ['signed', 'paid', 'dispensed'].indexOf(prescription.status) >= index
            return (
              <li className={cn('flex min-w-0 flex-col gap-1 border-t-2 pt-2', completed ? 'border-primary' : 'text-muted-foreground')} key={status}>
                <span className="flex items-center gap-1">
                  {completed ? <CheckIcon aria-hidden="true" className="size-3 shrink-0" /> : null}
                  {status === 'signed'
                    ? (locale === 'zh-CN' ? '开具' : 'Issuance')
                    : status === 'paid'
                      ? (locale === 'zh-CN' ? '缴费' : 'Payment')
                      : (locale === 'zh-CN' ? '调剂' : 'Dispensing')}
                </span>
                {status === 'signed' ? <span>{formatClinicalDateTime(prescription.authoredAt, locale)}</span> : null}
                {completed ? null : <span>{locale === 'zh-CN' ? '待完成' : 'Pending'}</span>}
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

  const issuedSet = new Set(prescription?.status === 'withdrawn' ? [] : prescription?.items.map(item => item.catalogItemId) ?? [])
  const unissuedManualItems = items.filter(item => !issuedSet.has(item.catalogItemId))
  const allPrescriptions = state?.prescriptionHistory !== undefined && state.prescriptionHistory.length > 0
    ? state.prescriptionHistory
    : prescription === undefined
      ? []
      : [prescription]
  const allNoMedications = state?.noMedicationHistory !== undefined && state.noMedicationHistory.length > 0
    ? state.noMedicationHistory
    : noMedicationConclusion === undefined
      ? []
      : [noMedicationConclusion]
  const hasWithdrawnRecord = allPrescriptions.some(item => item.status === 'withdrawn')
    || allNoMedications.some(item => item.withdrawal !== undefined)
  const showActiveOrReadOnlyPrescriptionCard = prescription !== undefined && (hasActivePrescription || readOnly)
  const showPrescriptionHistory = readOnly && showActiveOrReadOnlyPrescriptionCard
    ? allPrescriptions.length + allNoMedications.length > 1
    : hasWithdrawnRecord || allPrescriptions.length + allNoMedications.length > 1

  return (
    <section
      aria-labelledby="medication-conclusion-heading"
      className="flex flex-col gap-4"
      id={elementId}
      tabIndex={-1}
    >
      <AlertDialog pending={actions.deleteDraft.pending} onOpenChange={setClearPrivateDraftOpen} open={clearPrivateDraftOpen}>
        <AlertDialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>{locale === 'zh-CN' ? '确认清空处方草稿' : 'Clear the prescription draft?'}</AlertDialogTitle>
            <AlertDialogDescription>{locale === 'zh-CN' ? '将清空处方草稿及尚未加入的用药输入，已开具处方不受影响。' : 'Clear the prescription draft and unfinished medicine input. Issued prescriptions remain valid.'}</AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="flex flex-col gap-1.5 text-sm">
            {(items.length > 0 ? items : state?.draft?.items ?? []).map(item => {
              const medication = catalogById.get(item.catalogItemId)
              const { unit } = resolveMedicationDisplayMeta(item, medication)
              return <li className="flex flex-wrap justify-between gap-2" key={item.catalogItemId}>
                <span className="font-medium">{(locale === 'zh-CN' ? medication?.nameZh : medication?.nameEn) ?? item.referenceProduct?.genericName ?? item.catalogItemId}</span>
                <span className="text-muted-foreground">{messages.quantity} {item.quantity}{unit ? ` ${unit}` : ''}</span>
              </li>
            })}
          </ul>
          {!clearPrivateDraftFailed && actions.deleteDraft.error === null ? null : <ErrorAlert title={messages.operationFailed}
            message={actions.deleteDraft.error === null ? (locale === 'zh-CN' ? '清空失败，请重试。尚未清除的输入已保留。' : 'Could not discard the draft. Remaining input is retained; retry.') : getWorkspaceErrorMessage(actions.deleteDraft.error, messages)} />}
          <AlertDialogFooter>
            <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
            <AlertDialogAction disabled={!canEditDraft || operationPending || recoveryPending} onClick={() => {
              if (!canEditDraft || operationPending || recoveryPending) return
              setClearPrivateDraftFailed(false)
              const removedIds = items.map(item => item.catalogItemId)
              if (state?.draft !== undefined) {
                draftDeletionRef.current = {
                  revision: currentRevision,
                  clearComposer: true,
                  composerRevision,
                  removedCatalogItemIds: removedIds,
                }
                setDraftDeletionActive(true)
                actions.deleteDraft.onSubmit()
                return
              } else {
                if (!privateDraft.save(previous => ({ ...previous, items: [], dirty: false })) || !composerDraft.clear()) {
                  setClearPrivateDraftFailed(true); return
                }
                if (removedIds.length > 0) {
                  const bridge = useClinicalSuggestionsBridgeStore.getState()
                  for (const removedId of removedIds) {
                    bridge.notifyCenterDraftRemoved(detail.caseId, { domain: 'prescription', catalogItemId: removedId })
                  }
                }
              }
              if (!preferences.save(previous => ({ ...previous, edits: Object.fromEntries(Object.entries(previous.edits).filter(([, edit]) => !edit.formOwned)) }))) {
                setClearPrivateDraftFailed(true); return
              }
              setRetainedDeletion(undefined)
              setComposerEditIndex(undefined)
              setClearPrivateDraftOpen(false)
            }}>{locale === 'zh-CN' ? '确认清空' : 'Clear draft'}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold" id="medication-conclusion-heading">
          {messages.medicationConclusion}
        </h3>
      </div>

      {noMedicationConclusion === undefined ? null : (
        <Alert>
          <CheckIcon aria-hidden="true" />
          <AlertTitle>{messages.noMedicationConfirmed}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{messages.authoredAt} · {formatClinicalDateTime(noMedicationConclusion.authoredAt, locale)}</span>
            <div className="flex flex-wrap items-center gap-2">
              {canNavigateToRecordRevision ? (
                <Button
                  className="h-auto max-w-full whitespace-normal py-1 text-left"
                  onClick={() => onReviseRecord?.('本次门诊评估无需开具药物处方。')}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {locale === 'zh-CN' ? '补充病历评估/处置/随访' : 'Update clinical record'}
                </Button>
              ) : null}
              {!readOnly && actions.withdrawNoMedication !== undefined ? (
                <AlertDialog pending={actions.withdrawNoMedication.pending}>
                  <AlertDialogTrigger render={<Button disabled={operationPending} size="sm" type="button" variant="outline" />}>
                    <RotateCcwIcon data-icon="inline-start" />{messages.withdrawNoMedication}
                  </AlertDialogTrigger>
                  <AlertDialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto">
                    <AlertDialogHeader>
                      <AlertDialogTitle>{messages.withdrawNoMedicationTitle}</AlertDialogTitle>
                      <AlertDialogDescription>{messages.withdrawNoMedicationDescription}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
                      <AlertDialogAction
                        data-agent-confirm={messages.confirmWithdrawal}
                        disabled={actions.withdrawNoMedication.pending}
                        onClick={actions.withdrawNoMedication.onSubmit}
                      >
                        <RotateCcwIcon data-icon="inline-start" />{messages.confirmWithdrawal}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      )}
      {actions.withdrawNoMedication?.error == null ? null : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(actions.withdrawNoMedication.error, messages)}
          title={getWorkspaceErrorTitle(actions.withdrawNoMedication.error, messages, messages.operationFailed)}
        />
      )}

      <DoctorOrderWorkspace
        hasRecords={showActiveOrReadOnlyPrescriptionCard || showPrescriptionHistory}
        entry={readOnly || noMedicationConclusion !== undefined ? null : (
          <div className="flex min-w-0 flex-col gap-3">
            {conclusionModeControl}
            {mode === 'prescription' ? draftEntrySection : noMedicationPanel}
          </div>
        )}
        pending={
          <div className="min-w-0 @min-[800px]/order-workspace:sticky @min-[800px]/order-workspace:top-2">
            <DoctorRecommendationsPanel
              headerExtra={composerOpen ? null : pendingEditorNotice}
              hideManualBadge
              manualControls={composerOpen ? null : clearDraftControl}
              confirmationBlockedReason={pendingEditorChanges ? pendingEditorMessage : undefined}
              allowedRoutesFor={catalogItemId => catalogById.get(catalogItemId)?.allowedRouteCodes}
              caseId={detail.caseId}
              enabled={!readOnly && noMedicationConclusion === undefined && mode === 'prescription'}
              disabled={!canEditDraft || pending}
              orderGate={effectiveOrderGate}
              inputRevision={recommendationRevision}
              kind="prescription"
              locale={locale}
              issuedCatalogItemIds={issuedSet}
              expectedDraftVersion={state?.draftVersion ?? 0}
              encounter={detail.encounter}
              resolveExistingDraft={state?.draft !== undefined}
              onManualChange={changePreparedItem}
              onManualEdit={value => {
                if (value.kind !== 'prescription') return
                const index = items.findIndex(item => item.catalogItemId === value.catalogItemId)
                if (index < 0) return
                const item = items[index]!
                if (item.referenceProduct === undefined && !catalogById.has(item.catalogItemId)) return
                locateEditor(item.key)
              }}
              onManualRemove={removePreparedItem}
              onConfirmed={consumePreparedItems}
              itemActions={value => value.kind === 'prescription'
                ? <>
                  {items.some(item => item.catalogItemId === value.catalogItemId && pendingEditorKeys.has(item.key)) ? <Badge variant="warning">{locale === 'zh-CN' ? '未保存' : 'Unsaved'}</Badge> : null}
                  <MedicationInsertTriggerButton locale={locale} onOpen={() => setPageInsertTarget(insertTargetFor(value))} />
                </>
                : null}
              itemDetails={value => {
                if (value.kind !== 'prescription') return null
                const { specText, unit } = resolveMedicationDisplayMeta(value, catalogById.get(value.catalogItemId))
                const unitText = value.quantity !== null && unit
                  ? `${locale === 'zh-CN' ? '发药总量 ' : 'Total '}${value.quantity} ${unit}`
                  : undefined
                const detailText = [specText || undefined, unitText].filter(Boolean).join(' · ')
                return <>
                  {detailText ? <p className="break-words text-xs text-muted-foreground">{detailText}</p> : null}
                  <OrderSetRiskNotes catalogItemId={value.catalogItemId} locale={locale} risks={risks} />
                </>
              }}
              manualItems={unissuedManualItems.map(item => {
                const parsedRoute = medicationRouteSchema.safeParse(item.routeCode)
                return {
                  label: item.referenceProduct?.genericName
                    ?? (locale === 'zh-CN' ? catalogById.get(item.catalogItemId)?.nameZh : catalogById.get(item.catalogItemId)?.nameEn)
                    ?? item.catalogItemId,
                  value: {
                    source: 'manual', kind: 'prescription', catalogItemId: item.catalogItemId,
                    doseText: item.doseText || null, frequencyCode: item.frequencyCode || null,
                    routeCode: parsedRoute.success ? parsedRoute.data : null,
                    courseDays: item.courseDays, quantity: item.quantity,
                    ...(item.instructions?.trim() ? { instructions: item.instructions.trim() } : {}),
                    ...(item.referenceProduct === undefined ? {} : { referenceProduct: item.referenceProduct })
                  },
                } satisfies ManualPreparedItem
              })}
              manualUnavailableReason={manualPreparedUnavailableReason}
              unavailableReason={suggestion => {
                if (isRecommendationAvailable(suggestion)) return undefined
                if (items.some(item => item.referenceProduct !== undefined)) {
                  return messages.prescriptionIssueReason_mixedCatalogSources
                }
                if (suggestion.kind === 'prescription') {
                  const candidate = catalogById.get(suggestion.catalogItemId)
                  const mismatch = candidate === undefined ? undefined : indicationMismatchReason(candidate)
                  if (mismatch !== undefined) return mismatch
                }
                return messages.recommendationRequestTargetUnavailable
              }}
              scope={recommendationScope}
            />
          </div>
        }
        records={!showActiveOrReadOnlyPrescriptionCard && !showPrescriptionHistory ? null : (
          <div className="flex min-w-0 flex-col gap-4">
            {!showActiveOrReadOnlyPrescriptionCard || prescription === undefined ? null : (
              <div className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3">
                {issuedSummary}
                <section aria-label={locale === 'zh-CN' ? '药品列表' : 'Medication list'} className="flex min-w-0 flex-col gap-3">
                  <Input
                    aria-label={locale === 'zh-CN' ? '搜索处方药品' : 'Search prescription medications'}
                    onChange={event => setRecordSearch(event.currentTarget.value)}
                    placeholder={locale === 'zh-CN' ? '搜索药品名称、编码或厂家' : 'Search name, code, or manufacturer'}
                    ref={recordSearchRef}
                    value={recordSearch}
                  />
                  {visibleRecords.length === 0 ? (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>{locale === 'zh-CN' ? '没有匹配的记录' : 'No matching records'}</EmptyTitle>
                        <EmptyDescription>{locale === 'zh-CN' ? '搜索为空不会删除处方记录。' : 'Searching does not delete prescription records.'}</EmptyDescription>
                      </EmptyHeader>
                      <Button onClick={() => setRecordSearch('')} size="sm" type="button" variant="outline">
                        {locale === 'zh-CN' ? '查看全部记录' : 'Show all records'}
                      </Button>
                    </Empty>
                  ) : (
                    <div className="min-w-0 overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>{locale === 'zh-CN' ? '药品通用名' : 'Medication'}</TableHead>
                            <TableHead>{locale === 'zh-CN' ? '规格与包装' : 'Strength & package'}</TableHead>
                            <TableHead>{locale === 'zh-CN' ? '用法用量与疗程' : 'Directions & course'}</TableHead>
                            <TableHead className="w-20">{messages.quantity}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {visibleRecords.map(item => {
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
                </section>
              </div>
            )}
            {!showPrescriptionHistory ? null : (
              <PrescriptionHistory
                activeNoMedicationId={noMedicationConclusion?.id}
                activePrescriptionId={hasActivePrescription ? prescription.id : undefined}
                catalogById={catalogById}
                locale={locale}
                noMedications={allNoMedications}
                prescriptions={allPrescriptions}
                showWithdrawalRefundNote={!readOnly}
                withTopBorder={showActiveOrReadOnlyPrescriptionCard || noMedicationConclusion !== undefined}
              />
            )}
          </div>
        )}
        details={null}
      />

      {/* 结论方式控制位于左主列顶部（见 conclusionModeControl）；页脚只保留需要整页可见的错误提示。 */}
      {hasActivePrescription || noMedicationConclusion !== undefined || actions.saveDraft.error === null ? null : extractClinicalQualityError(actions.saveDraft.error) ? (
        <ClinicalQualityBanner error={actions.saveDraft.error} locale={locale} />
      ) : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(actions.saveDraft.error, messages)}
          title={getWorkspaceErrorTitle(actions.saveDraft.error, messages, messages.operationFailed)}
        />
      )}
      {hasActivePrescription || noMedicationConclusion !== undefined || actions.deleteDraft.error === null ? null : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(actions.deleteDraft.error, messages)}
          title={getWorkspaceErrorTitle(actions.deleteDraft.error, messages, messages.operationFailed)}
        />
      )}

      {/* 开具拒绝独立于编辑权限渲染：并发无药结论或既有处方会让刷新后的 canEditDraft 翻 false，
          若留在编辑块内，竞态场景下医生只看到状态变化而丢失新承诺的可操作拦截文案。 */}
      {actions.issue.error === null ? null : extractClinicalQualityError(actions.issue.error) ? (
        <ClinicalQualityBanner
          error={actions.issue.error}
          locale={locale}
          onSubmitOverride={override => actions.issue.onSubmit(override)}
          pending={!canEditDraft || operationPending || recoveryPending}
        />
      ) : (
        <ErrorAlert
          message={getPrescriptionIssueErrorMessage(actions.issue.error, messages)}
          title={getWorkspaceErrorTitle(actions.issue.error, messages, messages.operationFailed)}
        />
      )}
      <MedicationPackageInsertSheet locale={locale} onClose={() => setPageInsertTarget(null)} target={pageInsertTarget} />
    </section>
  )
}

function prescriptionStatusLabel(
  status: 'dispensed' | 'paid' | 'signed' | 'withdrawn',
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (status === 'signed') return messages.prescriptionStatus_signed
  if (status === 'paid') return messages.prescriptionStatus_paid
  if (status === 'dispensed') return messages.prescriptionStatus_dispensed
  return messages.prescriptionStatus_withdrawn
}
