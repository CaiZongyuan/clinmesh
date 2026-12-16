import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import { medicationRouteSchema, type MedicationRoute } from '@clinmesh/contracts/medication-safety'
import {
  doctorPreparationSelectionSchema, type DoctorPreparationSelection,
  type DoctorRecommendationKind,
  type DoctorRecommendationState, type DoctorRecommendationSuggestion,
  type DoctorReviewedInvestigationService,
} from '@clinmesh/contracts/doctor-recommendations'
import { outpatientOrderPrerequisiteCodeSchema, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { PathologySourceProcedure } from '@clinmesh/contracts/pathology'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { replaceEqualDeep, useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDownIcon, RefreshCwIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ApiClientError, confirmDoctorPreparation, getDoctorInvestigationConfirmation, newIdempotencyKey } from '../../shell/api-client.ts'
import {
  ClinicalQualityBanner,
  extractClinicalQualityError,
  invalidateDiseasePackQueries,
  PackDismissedLine,
  PackDismissForm,
  PackSourceTag,
  useDismissClinicalPrompt,
} from '../cds/index.ts'
import { getPrescriptionIssueErrorMessage, getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { indicationLabel as laboratoryIndicationLabel } from '../diagnostics/index.ts'
import { DoctorDraftEditorScope, DoctorDraftItem, DoctorDraftField as Field, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { useOrderDetails } from './doctor-order-workspace.tsx'
import { PackExternalVerify, PackPendingRow, PackSettledRows } from './pack-panel-parts.tsx'
import type { PackPanelSupport } from './pack-panel-support.tsx'
import { packDismissLabel, type PackSuggestionRow } from './pack-suggestion-model.ts'
import { doctorPreparationItemIdentity as identity } from './doctor-preparation-identity.ts'
import { doctorRecommendationsKey, useDoctorPreparation, useDoctorPreparationJob, type DraftPreferences, type PreparationDraft } from './doctor-preparation-state.tsx'
import { OUTPATIENT_INVESTIGATION_DRAFT_LIMIT, prepareInvestigationConfirmationIntent, useInvestigationConfirmationIntent, useInvestigationPreferences, type InvestigationConfirmationIntent } from './investigation-draft-storage.ts'
import { DiagnosisVerificationBadge, diagnosisVerificationOptions } from './diagnosis-verification.tsx'
import { DiagnosisRoleControl, sortDiagnosesPrimaryFirst } from './diagnosis-role-control.tsx'

export type { PreparationDraft } from './doctor-preparation-state.tsx'

export const doctorRecommendationKindTitles: Record<DoctorRecommendationKind, [string, string]> = {
  laboratory: ['待开具检验', 'Laboratory orders'], imaging: ['待开具放射检查', 'Imaging orders'], pathology: ['待开具病理会诊', 'Pathology orders'],
  diagnosis: ['待确认诊断', 'Diagnoses to confirm'], prescription: ['待开具处方', 'Prescription to issue'],
}
const evidenceSignature = (state: DoctorRecommendationState, item: DoctorRecommendationSuggestion) => JSON.stringify([
  [...new Set(item.caseEvidenceIds.map(id => { const evidence = state.caseEvidence.find(evidence => evidence.id === id); return JSON.stringify([evidence?.kind, evidence?.text]) }))].toSorted(),
  [...new Set(item.guidelineEvidenceIds.map(id => { const evidence = state.guidelines.find(evidence => evidence.id === id); return JSON.stringify([evidence?.sourceHash, evidence?.text]) }))].toSorted(),
])
const serviceReviewSignature = (service: DoctorReviewedInvestigationService | undefined) => {
  const price = service?.outpatientBilling
  return JSON.stringify([service?.id, service?.version, price == null ? null
    : [price.id, price.version, price.priceFen, price.currency, price.unit, price.source, price.effectiveOn]])
}
function selection(item: DoctorRecommendationSuggestion): PreparationDraft {
  const source = { source: 'agent' as const, suggestionId: item.id }
  if (item.kind === 'diagnosis') return {
    ...source, kind: item.kind, catalogItemId: item.catalogItemId, role: item.role ?? null, verificationStatus: item.verificationStatus ?? 'provisional',
    ...(item.referenceConcept === undefined ? {} : { referenceConcept: item.referenceConcept })
  }
  if (item.kind === 'prescription') {
    const parsedRoute = medicationRouteSchema.safeParse(item.routeCode)
    return {
      ...source, kind: item.kind, catalogItemId: item.catalogItemId,
      doseText: item.doseText, frequencyCode: item.frequencyCode, routeCode: parsedRoute.success ? parsedRoute.data : null, courseDays: item.courseDays, quantity: item.quantity,
    }
  }
  if (item.kind === 'laboratory') return { ...source, kind: item.kind, catalogItemId: item.catalogItemId, indicationCode: item.indicationCode }
  if (item.kind === 'imaging') return { ...source, kind: item.kind, serviceId: item.serviceId, indication: item.indication }
  return { ...source, kind: item.kind, serviceId: item.serviceId, sourceProcedureReference: item.sourceProcedureReference, purpose: item.purpose }
}
function clinicalValue(item: PreparationDraft) {
  if (item.kind === 'diagnosis') return JSON.stringify([identity(item), item.role, item.verificationStatus, item.note ?? ''])
  if (item.kind === 'prescription') return JSON.stringify([identity(item), item.doseText, item.frequencyCode, item.routeCode, item.courseDays, item.quantity, item.instructions ?? ''])
  if (item.kind === 'laboratory') return JSON.stringify([identity(item), item.indicationCode, serviceReviewSignature(item.reviewedService)])
  if (item.kind === 'imaging') return JSON.stringify([identity(item), item.indication, serviceReviewSignature(item.reviewedService)])
  return JSON.stringify([identity(item), item.sourceProcedureReference, item.purpose, serviceReviewSignature(item.reviewedService)])
}
function complete(item: PreparationDraft) {
  if (item.kind === 'diagnosis' && item.role === 'primary' && item.verificationStatus === 'refuted') return false
  return doctorPreparationSelectionSchema.safeParse(item).success
}
function frequencyLabel(code: string | null, zh: boolean) {
  const messages = getWorkspaceMessages(zh ? 'zh-CN' : 'en-US')
  return code === null || code.trim() === ''
    ? messages.recommendationFieldPending
    : formatMedicationFrequency(code, zh ? 'zh-CN' : 'en-US')
}
function routeLabel(code: MedicationRoute | null, zh: boolean) {
  const messages = getWorkspaceMessages(zh ? 'zh-CN' : 'en-US')
  return code === null ? messages.recommendationFieldPending : formatMedicationRoute(code, zh ? 'zh-CN' : 'en-US')
}
function indicationLabel(code: string, zh: boolean) {
  const messages = getWorkspaceMessages(zh ? 'zh-CN' : 'en-US')
  const mapped = laboratoryIndicationLabel(code, messages)
  return mapped === code ? messages.recommendationFieldPending : mapped
}
function summary(item: PreparationDraft, zh: boolean) {
  if (item.kind === 'diagnosis') return item.role === null ? zh ? '主次待确认' : 'Choose the diagnosis role' : item.role === 'primary' ? zh ? '主诊断' : 'Primary' : zh ? '次诊断' : 'Secondary'
  if (item.kind === 'prescription') return complete(item) ? `${item.doseText} · ${frequencyLabel(item.frequencyCode, zh)} · ${routeLabel(item.routeCode, zh)} · ${item.courseDays} ${zh ? '天' : 'days'} · ${item.quantity}${item.instructions ? ` · ${item.instructions}` : ''}` : zh ? '用法用量待补充' : 'Complete the prescription fields'
  if (item.kind === 'laboratory') return indicationLabel(item.indicationCode, zh)
  return item.kind === 'imaging' ? item.indication : item.purpose
}

export type ManualPreparedItem = { label: string; value: PreparationDraft }
type PreparedRow = { key: string; label: string; value: PreparationDraft; signature: string; item?: DoctorRecommendationSuggestion; pack?: PackSuggestionRow }
const removalSignature = (row: PreparedRow) => row.item === undefined ? clinicalValue(row.value) : JSON.stringify([row.signature, clinicalValue(selection(row.item))])

function caseContainsConfirmation(detail: DoctorCaseDetail, result: Awaited<ReturnType<typeof confirmDoctorPreparation>>) {
  if (result.recordIds.length === 0) return false
  if (detail.encounter?.versionId === undefined) return false
  if (BigInt(detail.encounter.versionId) < BigInt(result.encounterVersion)) return false
  const kind = result.kind
  const version = kind === 'diagnosis' ? detail.diagnosis?.draftVersion : kind === 'prescription' ? detail.medicationConclusion?.draftVersion
    : kind === 'laboratory' ? detail.laboratoryRequests?.draftVersion : kind === 'imaging' ? detail.imagingRequests?.draftVersion : detail.pathologyRequests?.draftVersion
  const ids = kind === 'diagnosis' ? [detail.diagnosis?.confirmation?.id] : kind === 'prescription' ? [detail.medicationConclusion?.prescription?.id]
    : (kind === 'laboratory' ? detail.laboratoryRequests?.requests : kind === 'imaging' ? detail.imagingRequests?.requests : detail.pathologyRequests?.requests)?.map(record => record.id) ?? []
  return (version ?? 0) >= result.draftVersion && result.recordIds.every(id => ids.includes(id))
}

export function DoctorRecommendationsPanel({ caseId, kind, enabled, inputRevision, scope, locale = 'zh-CN', unavailableReason, manualUnavailableReason, manualItems: suppliedManualItems = [], manualControls, itemActions, itemDetails, investigationServiceFor, pathologySourcesFor, allowedRoutesFor, issuedCatalogItemIds, pack, packDiagnosis, onManualChange, onManualEdit, onManualRemove, onPromotePrimaryDiagnosis, onConfirmed, encounter, resolveExistingDraft = false, expectedDraftVersion, disabled = false, confirmationBlockedReason, orderGate, cardTitle, cardSubtitle, surface = 'info', confirmLabel, confirmVariant = 'outline', footerLeading, headerExtra, hideWhenCompactSettled = false, hideCheckboxesWhenManualOnly = false, disableInlineDetails = false, hideManualBadge = false, hideDuplicateAdjustButton = false, emptyMessage }: {
  caseId: string; kind: DoctorRecommendationKind; enabled: boolean; inputRevision?: string | undefined; scope?: string | undefined; locale?: WorkspaceLocale | undefined
  disabled?: boolean | undefined
  /** Aggregate submission gate; individual rows and their editors remain available. */
  confirmationBlockedReason?: string | undefined
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  manualItems?: ManualPreparedItem[] | undefined
  itemActions?: ((value: PreparationDraft) => ReactNode) | undefined
  itemDetails?: ((value: PreparationDraft) => ReactNode) | undefined
  investigationServiceFor?: ((value: PreparationDraft, state: DoctorRecommendationState | undefined) => DoctorReviewedInvestigationService | undefined) | undefined
  pathologySourcesFor?: ((value: PreparationDraft) => PathologySourceProcedure[]) | undefined
  allowedRoutesFor?: ((catalogItemId: string) => readonly MedicationRoute[] | undefined) | undefined
  manualControls?: ReactNode
  issuedCatalogItemIds?: ReadonlySet<string>
  /** 专病包建议行（排雷项、识别提示）与外院核实链接；缺省时面板行为不变。 */
  pack?: PackPanelSupport | undefined
  packDiagnosis?: { contains: (name: string) => boolean; add: (name: string) => Promise<void> }
  onManualChange?: ((item: ManualPreparedItem) => boolean | string | void) | undefined
  onManualEdit?: ((value: PreparationDraft) => void) | undefined
  onManualRemove?: ((value: PreparationDraft) => void) | undefined
  onPromotePrimaryDiagnosis?: ((catalogItemId: string) => void) | undefined
  encounter?: { id: string; versionId: string } | undefined
  resolveExistingDraft?: boolean | undefined
  manualUnavailableReason?: ((value: PreparationDraft, state: DoctorRecommendationState | undefined) => string | undefined) | undefined
  onConfirmed?: ((values: PreparationDraft[], result: Awaited<ReturnType<typeof confirmDoctorPreparation>>) => boolean | void) | undefined
  expectedDraftVersion?: number | undefined
  unavailableReason?: ((suggestion: DoctorRecommendationSuggestion, state: DoctorRecommendationState | undefined) => string | undefined) | undefined
  cardTitle?: string | undefined
  cardSubtitle?: string | undefined
  surface?: 'info' | 'card' | undefined
  confirmLabel?: string | undefined
  confirmVariant?: 'default' | 'outline' | undefined
  footerLeading?: ReactNode
  headerExtra?: ReactNode
  hideWhenCompactSettled?: boolean | undefined
  hideCheckboxesWhenManualOnly?: boolean | undefined
  disableInlineDetails?: boolean | undefined
  hideManualBadge?: boolean | undefined
  hideDuplicateAdjustButton?: boolean | undefined
  emptyMessage?: string | undefined
}) {
  const preparation = useDoctorPreparation(), client = useQueryClient(), zh = locale === 'zh-CN'
  const dismissDraftItem = useDoctorDraftItemEdit()
  const packDismiss = useDismissClinicalPrompt({ caseId, kind: 'outpatient' }, scope)
  const [dismissingKey, setDismissingKey] = useState<string>()
  const addAdvisory = useMutation({
    mutationFn: async ({ row }: { row: PackSuggestionRow; scope: string }) => {
      if (row.diseaseName !== undefined && packDiagnosis !== undefined) {
        await packDiagnosis.add(row.diseaseName)
      } else if (row.value !== undefined) {
        const result = onManualChange?.({ label: row.label, value: bindReview(row.value) })
        if (result !== true) {
          throw new Error(typeof result === 'string' && result.length > 0 ? result : zh
            ? '无法加入检验草稿，请检查清单后重试。' : 'Could not add the test. Check the draft list and retry.')
        }
      }
    },
  })
  const draftItemId = (value: PreparationDraft) => value.kind === 'imaging' || value.kind === 'pathology' ? value.serviceId : value.catalogItemId
  const localJob = useDoctorPreparationJob({ caseId, kind, enabled: enabled && preparation === undefined, paused: false, inputRevision, scope })
  const job = preparation?.jobs[kind] ?? localJob
  const independent = kind === 'laboratory' || kind === 'imaging' || kind === 'pathology'
  const preferenceKey = JSON.stringify([scope, caseId, encounter?.id ?? preparation?.detail?.encounter.id, kind])
  const storedPreferences = useInvestigationPreferences(preferenceKey)
  const originalIntent = useInvestigationConfirmationIntent(preferenceKey,
    { caseId, kind, encounterId: encounter?.id ?? preparation?.detail?.encounter.id })
  const currentStoredPreferences = (previous: DraftPreferences) => preparation?.reconcilePreferences(kind, previous) ?? previous
  const preferences = currentStoredPreferences(storedPreferences.value)
  const update = (fn: (value: typeof preferences) => typeof preferences) => storedPreferences.save(previous => fn(currentStoredPreferences(previous)))
  const [editing, setEditing] = useState<{ key: string; label: string; value: PreparationDraft; sourceValue: string; fingerprint: string; view: number; fields?: Record<string, string> }>()
  const [editError, setEditError] = useState(false)
  const [editDirty, setEditDirty] = useState(false)
  const [editSwitchBlocked, setEditSwitchBlocked] = useState(false)
  const orderDetails = useOrderDetails()
  const requestKeys = useRef(new Map<string, string>())
  const state = job.state, visible = state?.hidePreviousResults ? state : state === undefined || state.status === 'pending' || state.status === 'failed' ? job.previous : state
  const reviewedServices = useRef<Record<string, DoctorReviewedInvestigationService>>({})
  const bindReview = (value: PreparationDraft): PreparationDraft => {
    if (value.kind === 'diagnosis' || value.kind === 'prescription') return value
    const key = JSON.stringify([scope, caseId, identity(value)])
    const reviewedService = value.reviewedService ?? reviewedServices.current[key] ?? investigationServiceFor?.(value, visible)
    if (reviewedService === undefined) return value
    reviewedServices.current[key] = reviewedService
    return { ...value, reviewedService }
  }
  const preparedSelection = (item: DoctorRecommendationSuggestion) => bindReview(selection(item))
  const manualItems = suppliedManualItems.map(row => ({ ...row, value: bindReview(row.value) }))
  const priceReviewChanged = (value: PreparationDraft) => investigationServiceFor !== undefined && value.kind !== 'diagnosis' && value.kind !== 'prescription'
    && serviceReviewSignature(value.reviewedService) !== serviceReviewSignature(investigationServiceFor(value, visible))
  const manualIdentity = JSON.stringify(manualItems)
  const manualOwnership = useRef({ identity: manualIdentity, token: 0 })
  if (manualOwnership.current.identity !== manualIdentity) manualOwnership.current = { identity: manualIdentity, token: manualOwnership.current.token + 1 }
  const manualRowOwners = useRef<Record<string, { identity: string; token: number }>>({})
  manualRowOwners.current = Object.fromEntries(manualItems.map(row => {
    const key = identity(row.value), rowIdentity = JSON.stringify(row), previous = manualRowOwners.current[key]
    return [key, previous?.identity === rowIdentity ? previous : { identity: rowIdentity, token: manualOwnership.current.token }]
  }))
  const manualKeys = new Set(manualItems.map(row => identity(row.value)))
  const packRows = pack?.rows ?? []
  const recordIdentity = JSON.stringify([scope, caseId, kind])
  const restoredForm = useRef<string | undefined>(undefined)
  const restoringForm = restoredForm.current !== recordIdentity
  const conflicts = new Set(manualItems.filter(row => {
    const proposed = visible?.items.find(item => identity(item) === identity(row.value))
    return proposed !== undefined && clinicalValue(row.value) !== clinicalValue(preparedSelection(proposed))
  }).map(row => identity(row.value)))
  const baseRows: PreparedRow[] = [
    ...manualItems.map(row => ({ ...row, key: identity(row.value), signature: JSON.stringify([state?.inputFingerprint, clinicalValue(row.value), manualOwnership.current.token]) })),
    ...(visible?.items ?? []).filter(item => !manualKeys.has(identity(item))).map(item => ({
      key: identity(item), label: item.label,
      item, value: preparedSelection(item), signature: evidenceSignature(visible!, item)
    })),
  ]
  for (const packRow of packRows) {
    if (packRow.state !== 'pending' || packRow.value === undefined || packRow.tipOnly) continue
    const value = bindReview(packRow.value), key = identity(value)
    if (!baseRows.some(row => row.key === key)) baseRows.push({ key, label: packRow.label, pack: packRow, signature: JSON.stringify(['pack', packRow.key]), value })
  }
  const deletedFormEdits = Object.entries(preferences.edits).filter(([key, edit]) => !restoringForm && edit.formOwned && !manualKeys.has(key))
  const changedFormItems = restoringForm || onManualChange === undefined ? [] : manualItems.filter(item => {
    const key = identity(item.value), edit = preferences.edits[key], row = baseRows.find(row => row.key === key)
    return !preferences.completed[key]?.includes(row!.signature)
      && (!edit?.formOwned || edit.label !== item.label || replaceEqualDeep(edit.selection, item.value) !== edit.selection)
  })
  useEffect(() => {
    if (storedPreferences.failed || deletedFormEdits.length === 0 && changedFormItems.length === 0) return
    update(previous => {
      const edits = { ...previous.edits }, removed = { ...previous.removed }
      for (const [key, edit] of deletedFormEdits) {
        if (edits[key] !== edit) continue
        delete edits[key]
        const automatic = baseRows.find(row => row.key === key && row.item !== undefined)
        if (automatic !== undefined) removed[key] = removalSignature(automatic)
      }
      for (const item of changedFormItems) {
        const key = identity(item.value)
        edits[key] = {
          ...edits[key], label: item.label, selection: item.value,
          fingerprint: edits[key]?.fingerprint ?? state?.inputFingerprint ?? '', formOwned: true
        }
      }
      return { ...previous, edits, removed }
    })
  })
  const alreadyIssued = (item: PreparationDraft | DoctorRecommendationSuggestion) =>
    issuedCatalogItemIds?.has(item.kind === 'imaging' || item.kind === 'pathology' ? item.serviceId : item.catalogItemId) === true
  const rows: Array<PreparedRow & { owner: DraftPreferences['edits'][string] | undefined }> = baseRows.filter(row => !alreadyIssued(row.value) && !deletedFormEdits.some(([key]) => key === row.key) && preferences.removed[row.key] !== removalSignature(row) && !preferences.completed[row.key]?.includes(row.signature))
    .map(row => ({ ...row, value: onManualChange !== undefined && manualKeys.has(row.key) && !(restoringForm && preferences.edits[row.key]?.formOwned) ? row.value : preferences.edits[row.key]?.selection ?? row.value, owner: preferences.edits[row.key] }))
  for (const [key, edit] of Object.entries(preferences.edits)) if (!alreadyIssued(edit.selection) && !deletedFormEdits.some(([deleted]) => deleted === key) && !rows.some(row => row.key === key) && preferences.removed[key] === undefined) {
    rows.push({ key, label: edit.label, value: edit.selection, signature: edit.fingerprint, owner: edit })
  }
  if (!independent) originalIntent.value?.rows.forEach((row, index) => {
    const value = originalIntent.value!.selections[index]!
    if (!rows.some(current => current.key === row.key) && !alreadyIssued(value) && !preferences.edits[row.key]
      && !preferences.completed[row.key]?.includes(row.signature)) rows.push({ ...row, value, owner: undefined })
  })
  if (kind === 'diagnosis' && rows.length > 1) {
    const sorted = sortDiagnosesPrimaryFirst(rows.map(row => ({
      role: row.value.kind === 'diagnosis' ? row.value.role : null,
      row,
    }))).map(item => item.row)
    rows.splice(0, rows.length, ...sorted)
  }
  const recordView = useRef({ identity: recordIdentity, token: 0 })
  if (recordView.current.identity !== recordIdentity) recordView.current = { identity: recordIdentity, token: recordView.current.token + 1 }
  const navigationIdentity = JSON.stringify([scope, caseId, kind, enabled])
  const navigation = useRef({ identity: navigationIdentity, token: 0 })
  if (navigation.current.identity !== navigationIdentity) navigation.current = { identity: navigationIdentity, token: navigation.current.token + 1 }
  const viewIdentity = JSON.stringify([navigationIdentity, inputRevision])
  const currentView = useRef({ identity: viewIdentity, token: 0 })
  if (currentView.current.identity !== viewIdentity) currentView.current = { identity: viewIdentity, token: currentView.current.token + 1 }
  const view = currentView.current.token
  const activeEditing = editing?.view === navigation.current.token ? editing : undefined
  const currentRows = useRef(rows)
  currentRows.current = rows
  const currentEdits = useRef(preferences.edits)
  currentEdits.current = preferences.edits
  const currentRemoved = useRef(preferences.removed)
  currentRemoved.current = preferences.removed
  const currentManualChange = useRef(onManualChange)
  currentManualChange.current = onManualChange
  const currentCompleted = useRef(preferences.completed)
  currentCompleted.current = preferences.completed
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const detail = preparation?.detail
  const currentDraftVersion = kind === 'diagnosis' ? detail?.diagnosis?.draftVersion ?? 0 : kind === 'prescription' ? detail?.medicationConclusion?.draftVersion ?? 0
    : kind === 'laboratory' ? detail?.laboratoryRequests?.draftVersion ?? 0 : kind === 'imaging' ? detail?.imagingRequests?.draftVersion ?? 0 : detail?.pathologyRequests?.draftVersion ?? 0
  const draftVersion = expectedDraftVersion ?? currentDraftVersion
  const submissionKey = JSON.stringify([scope, kind])
  type Submission = { state: Parameters<typeof confirmDoctorPreparation>[0]; selections: DoctorPreparationSelection[]; view: number; recordView: number; navigation: number; rows: typeof rows; draftVersion: number; resolveExistingDraft: boolean; submissionKey: string; token: string; scope: string | undefined; manualOwnership: number; manualItems: ManualPreparedItem[]; manualRowOwners: typeof manualRowOwners.current; clinicalOverride?: ClinicalOverrideInput; original?: InvestigationConfirmationIntent; recovery?: boolean }
  const synchronization = useRef(new Map<string, 'owned' | 'applied'>())
  const recordVisible = (request: Submission, result: Awaited<ReturnType<typeof confirmDoctorPreparation>>) => client.getQueriesData<DoctorCaseDetail>({ predicate: query => query.queryKey[0] === 'doctor-case' && query.queryKey.includes(request.state.caseId) })
    .some(([key, clinical]) => {
      const query = client.getQueryState(key)
      return clinical?.caseId === request.state.caseId && query?.status === 'success' && caseContainsConfirmation(clinical, result)
    })
  const synchronize = async (result: Awaited<ReturnType<typeof confirmDoctorPreparation>>, request: Submission) => {
    await Promise.all([
      client.invalidateQueries({ queryKey: doctorRecommendationsKey(request.scope, request.state.caseId, request.state.kind) }),
      client.invalidateQueries({ predicate: query => query.queryKey[0] === 'doctor-case' && query.queryKey.includes(request.state.caseId) }),
      client.invalidateQueries({ predicate: query => query.queryKey[0] === 'encounter-completion' }),
      client.invalidateQueries({ predicate: query => query.queryKey[0] === 'doctor-queue' }),
      invalidateDiseasePackQueries(client, request.scope, { caseId: request.state.caseId, kind: 'outpatient' }),
    ])
    const remainingIdentity = JSON.stringify(request.manualItems.filter(item => !request.rows.some(row => row.key === identity(item.value))))
    const ownsManual = manualOwnership.current.token === request.manualOwnership || onConfirmed !== undefined
      && manualOwnership.current.token === request.manualOwnership + 1 && manualOwnership.current.identity === remainingIdentity
    if (synchronization.current.get(request.token) === 'owned' && mounted.current && navigation.current.token === request.navigation
      && ownsManual && Object.keys(currentEdits.current).length === 0
      && manualItems.every(item => request.rows.some(row => row.key === identity(item.value))) && recordVisible(request, result)) {
      synchronization.current.set(request.token, 'applied')
      preparation?.confirmed(request.submissionKey)
    }
  }
  const refreshCatalogs = (request: Submission) => Promise.all([
    client.invalidateQueries({ queryKey: doctorRecommendationsKey(request.scope, request.state.caseId, request.state.kind) }),
    client.invalidateQueries({
      predicate: query => query.queryKey[0] === `doctor-case-${request.state.kind}-services`
        && query.queryKey[1] === request.state.caseId || request.state.kind === 'laboratory' && query.queryKey[0] === 'reference-catalog'
        && query.queryKey.includes('laboratory') && query.queryKey.includes(request.state.caseId)
    }),
  ])
  const restoreMissingInputs = (request: Submission, candidates: typeof rows) => {
    for (const row of candidates) {
      if (manualRowOwners.current[row.key] !== undefined
        || currentEdits.current[row.key] !== undefined || currentRemoved.current[row.key] !== undefined) continue
      const changeManual = currentManualChange.current
      const formOwned = row.value.source === 'manual' && changeManual !== undefined
      // 诊断和处方在原意图释放前禁止修改表单；先持久保留输入，再由恢复 effect 回填。
      if (formOwned && independent && changeManual?.({ label: row.label, value: row.value }) !== true) return false
      if (!update(previous => ({
        ...previous, edits: {
          ...previous.edits, [row.key]: {
            label: row.label, selection: row.value, fingerprint: request.state.inputFingerprint ?? '', formOwned,
          }
        }
      }))) return false
      if (formOwned && !independent) restoredForm.current = undefined
    }
    return true
  }
  const submission = useMutation({
    onMutate: request => { preparation?.setSubmitting(request.submissionKey, request.token, true) },
    onSettled: (_result, _error, request) => { preparation?.setSubmitting(request.submissionKey, request.token, false) },
    mutationFn: async (request: Submission) => {
      const intent = JSON.stringify([request.scope, request.state.caseId, request.state.kind, request.state.inputFingerprint, request.state.generation, request.draftVersion, request.resolveExistingDraft, request.selections, request.clinicalOverride ?? null])
      const key = independent ? newIdempotencyKey() : requestKeys.current.get(intent) ?? newIdempotencyKey(); requestKeys.current.set(intent, key)
      const frozen = request.original ?? prepareInvestigationConfirmationIntent({
        state: {
          caseId: request.state.caseId, kind: request.state.kind,
          encounterId: request.state.encounterId, encounterVersion: request.state.encounterVersion,
          ...(request.state.generation === undefined ? {} : { generation: request.state.generation }),
          ...(request.state.inputFingerprint === undefined ? {} : { inputFingerprint: request.state.inputFingerprint })
        },
        selections: request.selections, draftVersion: request.draftVersion, resolveExistingDraft: request.resolveExistingDraft, key,
        ...(request.clinicalOverride === undefined ? {} : { clinicalOverride: request.clinicalOverride }),
        rows: request.rows.map(({ label, key, signature }) => ({ label, key, signature }))
      })
      request.original = frozen
      if (!originalIntent.save(() => frozen)) throw new Error(zh ? '原开立操作无法保存，请恢复存储后再试。' : 'The original order could not be saved.')
      if (frozen.result !== undefined) return frozen.result
      const verifyContext = async () => {
        const authorized = await preparation?.verifySession() ?? true
        if (!authorized || !mounted.current || recordView.current.token !== request.recordView || navigation.current.token !== request.navigation) {
          throw new ApiClientError(409, 'INVESTIGATION_CONTEXT_CHANGED', 'The original investigation context changed')
        }
      }
      await verifyContext()
      if (request.recovery) {
        try {
          const result = await getDoctorInvestigationConfirmation(frozen.state.caseId, frozen.state.kind, frozen.key)
          if (result.results !== undefined && result.results.length !== frozen.selections.length) throw new ApiClientError(502, 'INVALID_RESPONSE', 'The receipt does not cover the original selections')
          return result
        }
        catch (error) { if (!(error instanceof ApiClientError) || error.status !== 404 || error.code !== 'COMMAND_RECEIPT_NOT_FOUND') throw error }
      }
      if (request.recovery) await verifyContext()
      try {
        return await confirmDoctorPreparation(frozen.state, frozen.draftVersion, frozen.selections, frozen.key, frozen.resolveExistingDraft, frozen.clinicalOverride)
      } catch (error) {
        // 只有原 POST 的确定拒绝才能释放意图；查询失败和网络错误都保留原 body/key。
        if (error instanceof ApiClientError && error.status === 409 && ['EXPECTED_VERSION_CONFLICT', 'WORKFLOW_CONFLICT', 'CATALOG_CONFLICT', 'DIAGNOSIS_PRIMARY_REQUIRED', ...outpatientOrderPrerequisiteCodeSchema.options, 'CLINICAL_QUALITY_ALERT', 'CLINICAL_QUALITY_RED_LINE'].includes(error.code)
          && mounted.current && recordView.current.token === request.recordView
          && (!request.recovery || restoreMissingInputs(request, request.rows))) originalIntent.save(() => null)
        throw error
      }
    },
    onError: async (error, request) => {
      if (!(error instanceof ApiClientError) || error.code !== 'CATALOG_CONFLICT') return
      await refreshCatalogs(request)
    },
    onSuccess: async (result, request) => {
      const successful = request.rows.filter((_, index) => result.results === undefined || result.results[index]?.status === 'succeeded')
      const ownsRecord = mounted.current && recordView.current.token === request.recordView
      if (!ownsRecord) { await synchronize(result, request); return }
      if (request.original !== undefined && !originalIntent.save(() => ({ ...request.original!, result }))) return
      const unchanged = successful.filter(row => {
        const current = currentRows.current.find(current => current.key === row.key)
        if (current === undefined && request.recovery && currentCompleted.current[row.key]?.includes(row.signature)) return true
        if (current === undefined || clinicalValue(current.value) !== clinicalValue(row.value)) return false
        if (request.recovery && request.state.kind !== 'prescription' && request.state.kind !== 'diagnosis') return true
        if (currentEdits.current[row.key] !== row.owner) return false
        const manualOwner = request.manualRowOwners[row.key]
        return manualOwner === undefined ? current.item === row.item : manualRowOwners.current[row.key] === manualOwner
      })
      if (unchanged.length === request.rows.length) synchronization.current.set(request.token, 'owned')
      if (unchanged.length > 0 && !update(previous => {
        return {
          ...previous, completed: {
            ...previous.completed, ...Object.fromEntries(unchanged.map(row => {
              const current = currentRows.current.find(current => current.key === row.key)
              const automatic = visible?.items.find(item => identity(item) === row.key)
              return [row.key, [row.signature, ...current === undefined ? [] : [current.signature], ...automatic === undefined ? [] : [evidenceSignature(visible!, automatic)]]]
            }))
          },
          edits: Object.fromEntries(Object.entries(previous.edits).filter(([key]) => !unchanged.some(row => row.key === key)))
        }
      })) return
      if (ownsRecord && onConfirmed?.(unchanged.map(row => row.value), result) === false) return
      if (ownsRecord && request.recovery
        && !restoreMissingInputs(request, request.rows.filter((_, index) => result.results?.[index]?.status === 'failed'))) return
      if (request.original !== undefined && !originalIntent.save(() => null)) return
      if (result.results?.some(item => item.status === 'failed' && item.code === 'CATALOG_CONFLICT')) await refreshCatalogs(request)
      await synchronize(result, request)
    },
  })
  const automaticReady = state?.status === 'ready' && !state.stale && !job.pending && job.error === null && !job.paused
  const rowUnavailable = (row: typeof rows[number]) => row.value.source === 'manual' ? manualUnavailableReason?.(row.value, visible) : row.item === undefined ? undefined : unavailableReason?.(row.item, visible)
  const available = rows.filter(row => complete(row.value) && !preferences.unselected.includes(row.key) && preferences.removed[row.key] === undefined
    && (row.value.source === 'manual' || automaticReady))
  const needsReview = (key: string) => {
    if (rows.some(row => row.key === key && priceReviewChanged(row.value))) return true
    if (preferences.removed[key] !== undefined) return true
    const edit = preferences.edits[key]
    return state !== undefined && edit?.reviewedFingerprint !== state.inputFingerprint
      && (conflicts.has(key) || edit !== undefined && edit.fingerprint !== state.inputFingerprint)
  }
  const submitting = submission.isPending && submission.variables?.view === view || preparation?.submitting(kind) === true
  const recoverOriginal = () => {
    const frozen = originalIntent.value
    if (frozen === null) return
    submission.mutate({
      state: frozen.state, selections: frozen.selections, rows: frozen.rows.map((row, index) => ({
        ...(!independent ? currentRows.current.find(current => current.key === row.key) : undefined),
        ...row, value: frozen.selections[index]!, owner: !independent ? currentEdits.current[row.key] : undefined,
      })),
      ...(frozen.clinicalOverride === undefined ? {} : { clinicalOverride: frozen.clinicalOverride }),
      original: frozen, recovery: true, view, recordView: recordView.current.token, navigation: navigation.current.token,
      draftVersion: frozen.draftVersion, resolveExistingDraft: frozen.resolveExistingDraft, submissionKey,
      token: newIdempotencyKey(), scope, manualOwnership: manualOwnership.current.token, manualItems, manualRowOwners: manualRowOwners.current
    })
  }
  const appliedReceipts = useRef(new Set<string>())
  useEffect(() => {
    const frozen = originalIntent.value
    if (frozen?.result === undefined || submitting || originalIntent.failed || storedPreferences.failed || appliedReceipts.current.has(frozen.key)) return
    appliedReceipts.current.add(frozen.key)
    recoverOriginal()
  }, [originalIntent.value, originalIntent.failed, storedPreferences.failed, submitting])
  useEffect(() => {
    if (!restoringForm || disabled || submitting) return
    restoredForm.current = recordIdentity
    for (const [key, edit] of Object.entries(preferences.edits)) {
      if (!edit.formOwned) continue
      if (onManualChange?.({ label: edit.label, value: edit.selection }) !== true) {
        update(previous => ({ ...previous, edits: { ...previous.edits, [key]: { ...edit, formOwned: false } } }))
      }
    }
  })
  const pending = job.pending || submitting
  const currentEncounter = encounter ?? detail?.encounter
  const manualOnly = available.every(row => row.value.source === 'manual') && currentEncounter !== undefined
  const confirmationContext = manualOnly ? { caseId, kind, encounterId: currentEncounter.id, encounterVersion: currentEncounter.versionId } : state
  const rolesValid = kind !== 'diagnosis' || available.filter(row => row.value.kind === 'diagnosis' && row.value.role === 'primary').length === 1
  const succeeded = submission.isSuccess && submission.variables.navigation === navigation.current.token
  const itemResults = succeeded ? submission.data.results : undefined
  const hasItemFailures = itemResults?.some(result => result.status === 'failed') === true
  const recordsUpdated = succeeded && recordVisible(submission.variables, submission.data)
  const subsequentIntent = succeeded && recordsUpdated
    && available.some(row => !submission.variables.rows.some(previous => clinicalValue(row.value) === clinicalValue(previous.value) && row.signature === previous.signature))
  const completedIntent = succeeded && !hasItemFailures && !subsequentIntent
  const refreshRecords = succeeded && submission.data.recordIds.length > 0 && !recordsUpdated
  const canConfirm = originalIntent.value === null && !originalIntent.failed && !storedPreferences.failed && !completedIntent && !disabled && rolesValid && confirmationContext !== undefined && !submitting
    && (!succeeded || submission.data.recordIds.length === 0 || recordsUpdated)
    && (manualOnly || !pending && !job.paused && job.error === null && !state?.stale
      && (state?.status === 'ready' || state?.status === 'missing-evidence' && available.every(row => row.value.source === 'manual')))
  const maxConfirmCount = kind === 'diagnosis' || kind === 'prescription' ? 8 : OUTPATIENT_INVESTIGATION_DRAFT_LIMIT
  const block = available.length > maxConfirmCount
    ? zh ? `一次最多选择 ${maxConfirmCount} 项。` : `Select at most ${maxConfirmCount} items.`
    : available.map(row => row.value.source === 'manual' ? manualUnavailableReason?.(row.value, visible) : row.item === undefined ? undefined : unavailableReason?.(row.item, visible)).find(reason => reason !== undefined)
  const submissionError = submission.isError && submission.variables?.view === view ? submission.error : null
  const workspaceMessages = getWorkspaceMessages(locale)
  const submissionMessage = submissionError === null
    ? null
    : kind === 'prescription'
      ? getPrescriptionIssueErrorMessage(submissionError, workspaceMessages)
      : getWorkspaceErrorMessage(submissionError, workspaceMessages)
  const failed = !completedIntent && (job.error !== null || state?.status === 'failed' || submissionError !== null)
  const inlineEditing = !disableInlineDetails && orderDetails?.hasRecords === true
  const pendingDetailVisible = inlineEditing && orderDetails.pendingVisible && activeEditing !== undefined
  const editingRow = rows.find(row => row.key === activeEditing?.key)
  const editingAvailable = editingRow !== undefined
  const manualEditingChanged = inlineEditing && editDirty && editingRow !== undefined && manualKeys.has(editingRow.key)
    && activeEditing?.sourceValue !== JSON.stringify(editingRow.value)
  useEffect(() => {
    if (!inlineEditing || editDirty || activeEditing === undefined || editingRow === undefined) return
    if (activeEditing.sourceValue === JSON.stringify(editingRow.value) && activeEditing.fingerprint === (state?.inputFingerprint ?? '')) return
    const next = {
      key: editingRow.key, label: editingRow.label,
      value: activeEditing.sourceValue === JSON.stringify(editingRow.value) ? activeEditing.value : { ...editingRow.value },
      sourceValue: JSON.stringify(editingRow.value), fingerprint: state?.inputFingerprint ?? '', view: navigation.current.token
    }
    if (JSON.stringify(activeEditing) !== JSON.stringify(next)) setEditing(next)
  }, [activeEditing, editDirty, editingRow, inlineEditing, state?.inputFingerprint])
  useEffect(() => {
    if (!enabled || !editingAvailable) {
      orderDetails?.setPendingVisible(false)
      setEditDirty(false)
    }
  }, [enabled, editingAvailable, orderDetails?.setPendingVisible])
  const openEditor = (row: typeof rows[number]) => {
    if (inlineEditing && editDirty && activeEditing !== undefined && activeEditing.key !== row.key) {
      setEditSwitchBlocked(true)
      orderDetails.setPendingVisible(true)
      return
    }
    setEditSwitchBlocked(false)
    if (!inlineEditing || !editDirty || activeEditing?.key !== row.key) {
      const currentService = investigationServiceFor?.(row.value, visible)
      const value = row.value.kind !== 'diagnosis' && row.value.kind !== 'prescription' && currentService !== undefined
        ? { ...row.value, reviewedService: currentService } : { ...row.value }
      setEditing({ key: row.key, label: row.label, value, sourceValue: JSON.stringify(row.value), fingerprint: state?.inputFingerprint ?? '', view: navigation.current.token })
      setEditDirty(false)
      setEditError(false)
    }
    if (inlineEditing) orderDetails.setPendingVisible(true)
  }
  const changeEditingField = (field: string, value: string) => {
    setEditDirty(true)
    setEditing(previous => previous === undefined ? undefined : { ...previous, fields: { ...previous.fields, [field]: value } })
  }
  const editingFields: Array<[string, string]> = activeEditing?.value.kind === 'prescription' ? [['doseText', zh ? '每次剂量' : 'Dose'], ['frequencyCode', zh ? '频次' : 'Frequency'], ['routeCode', zh ? '给药途径' : 'Route'], ['courseDays', zh ? '疗程（天）' : 'Days'], ['quantity', zh ? '数量' : 'Quantity']]
    : activeEditing?.value.kind === 'laboratory' ? [['indicationCode', zh ? '检查目的' : 'Indication']]
      : activeEditing?.value.kind === 'imaging' ? [['indication', zh ? '检查目的' : 'Indication']]
        : activeEditing?.value.kind === 'pathology' ? [['purpose', zh ? '会诊目的' : 'Purpose']] : []
  const adjustmentForm = (activeEditing === undefined ? null : <DoctorDraftEditorScope id={activeEditing.value.source === 'manual' ? draftItemId(activeEditing.value) : undefined} open>{commit => <form className="p-0" key={activeEditing.key} onSubmit={event => {
    event.preventDefault(); if (activeEditing.view !== navigation.current.token || disabled || submitting) return; const values = new FormData(event.currentTarget), { suggestionId: _id, ...base } = activeEditing.value
    const candidate = { ...(independent ? activeEditing.value : { ...base, source: 'manual' }), ...Object.fromEntries(values) }
    if ('courseDays' in candidate) candidate.courseDays = Number(values.get('courseDays'))
    if ('quantity' in candidate) candidate.quantity = Number(values.get('quantity'))
    if ('note' in candidate && typeof candidate.note === 'string' && candidate.note.trim() === '') delete candidate.note
    if ('instructions' in candidate && typeof candidate.instructions === 'string' && candidate.instructions.trim() === '') delete candidate.instructions
    const result = doctorPreparationSelectionSchema.safeParse(candidate)
    if (!result.success || !complete(result.data)) { setEditError(true); return }
    commit()
    dismissDraftItem(draftItemId(result.data))
    const formOwned = result.data.source === 'manual' && (onManualChange?.({ label: activeEditing.label, value: result.data }) === true || manualKeys.has(activeEditing.key))
    update(previous => {
      const { [activeEditing.key]: _removed, ...removed } = previous.removed
      return { ...previous, removed, edits: { ...previous.edits, [activeEditing.key]: { label: activeEditing.label, selection: result.data, fingerprint: activeEditing.fingerprint, reviewedFingerprint: activeEditing.fingerprint, formOwned } }, unselected: previous.unselected.filter(key => key !== activeEditing.key) }
    })
    setEditDirty(false)
    setEditSwitchBlocked(false)
    if (inlineEditing) setEditing(previous => previous === undefined ? undefined : { ...previous, value: result.data })
    else setEditing(undefined)
  }}><FieldGroup className="max-h-[55svh] overflow-y-auto px-4 py-3">
      {itemDetails?.(activeEditing.value)}
      {manualEditingChanged ? <p className="text-sm">{zh ? '左侧填写已更新，当前调整已保留，请核对后再保留。' : 'The manual fields changed. Your pending edits are preserved; review them before keeping them.'}</p> : null}
      {needsReview(activeEditing.key) ? <p className="text-sm">{zh ? '新资料已到达，请核对后决定保留、修改或移除。' : 'New information arrived. Review this item before keeping it.'}</p> : null}
      {activeEditing.value.kind === 'diagnosis' ? <Field><FieldLabel>{zh ? '诊断类别' : 'Diagnosis role'}</FieldLabel><ToggleGroup value={activeEditing.value.role === null ? [] : [activeEditing.value.role]} onValueChange={values => { setEditDirty(true); const role = values[0]; if (role === 'primary' || role === 'secondary') setEditing(previous => previous?.value.kind === 'diagnosis' ? { ...previous, value: { ...previous.value, role } } : previous) }}><ToggleGroupItem value="primary">{zh ? '主诊断' : 'Primary'}</ToggleGroupItem><ToggleGroupItem value="secondary">{zh ? '次诊断' : 'Secondary'}</ToggleGroupItem></ToggleGroup></Field> : null}
      {activeEditing.value.kind === 'diagnosis' ? <Field><FieldLabel htmlFor="prepared-verification-status">{zh ? '诊断状态' : 'Diagnosis status'}</FieldLabel><WorkspaceSelect id="prepared-verification-status" value={activeEditing.value.verificationStatus} items={diagnosisVerificationOptions(locale)} onValueChange={verificationStatus => { setEditDirty(true); if (verificationStatus !== null) setEditing(previous => previous?.value.kind === 'diagnosis' ? { ...previous, value: { ...previous.value, verificationStatus } } : previous) }} /></Field> : null}
      {activeEditing.value.kind === 'diagnosis' ? <Field><FieldLabel htmlFor="prepared-note">{zh ? '备注' : 'Note'}</FieldLabel><Textarea value={activeEditing.fields?.note ?? activeEditing.value.note ?? ''} onChange={event => changeEditingField('note', event.currentTarget.value)} id="prepared-note" maxLength={500} name="note" /></Field> : null}
      {activeEditing.value.kind === 'pathology' && activeEditing.value.source === 'manual' && pathologySourcesFor !== undefined ? <Field>
        <FieldLabel htmlFor="prepared-source-procedure">{zh ? '送检的既往手术' : 'Source procedure'}</FieldLabel>
        <WorkspaceSelect id="prepared-source-procedure" value={activeEditing.value.sourceProcedureReference}
          items={pathologySourcesFor(activeEditing.value).map(procedure => ({ value: procedure.sourceReference, label: `${procedure.display ?? procedure.code} · ${procedure.performedAt.slice(0, 10)}` }))}
          onValueChange={sourceProcedureReference => { setEditDirty(true); if (sourceProcedureReference !== null) setEditing(previous => previous?.value.kind === 'pathology' && previous.value.source === 'manual' ? { ...previous, value: { ...previous.value, sourceProcedureReference } } : previous) }} />
      </Field> : null}
      {editingFields.map(([field, label]) => {
        const value = field === 'doseText' && activeEditing.value.kind === 'prescription' ? activeEditing.value.doseText : field === 'frequencyCode' && activeEditing.value.kind === 'prescription' ? activeEditing.value.frequencyCode : field === 'routeCode' && activeEditing.value.kind === 'prescription' ? activeEditing.value.routeCode : field === 'courseDays' && activeEditing.value.kind === 'prescription' ? activeEditing.value.courseDays : field === 'quantity' && activeEditing.value.kind === 'prescription' ? activeEditing.value.quantity : field === 'indicationCode' && activeEditing.value.kind === 'laboratory' ? activeEditing.value.indicationCode : field === 'indication' && activeEditing.value.kind === 'imaging' ? activeEditing.value.indication : activeEditing.value.kind === 'pathology' ? activeEditing.value.purpose : ''
        return <Field key={field}><FieldLabel htmlFor={`prepared-${field}`}>{label}</FieldLabel>{field === 'frequencyCode' && activeEditing.value.kind === 'prescription' && activeEditing.value.referenceProduct === undefined
          ? <WorkspaceSelect id={`prepared-${field}`} value={activeEditing.value.frequencyCode} placeholder={zh ? '请选择频次' : 'Choose frequency'} items={[...new Set(['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE', ...activeEditing.value.frequencyCode ? [activeEditing.value.frequencyCode] : []])].map(code => ({ value: code, label: frequencyLabel(code, zh) }))}
            onValueChange={code => { setEditDirty(true); setEditing(previous => previous?.value.kind === 'prescription' ? { ...previous, value: { ...previous.value, frequencyCode: code } } : previous) }} />
          : field === 'routeCode' && activeEditing.value.kind === 'prescription'
            ? <WorkspaceSelect id={`prepared-${field}`} value={activeEditing.value.routeCode} placeholder={zh ? '请选择给药途径' : 'Choose route'} items={(activeEditing.value.referenceProduct?.allowedRouteCodes ?? allowedRoutesFor?.(activeEditing.value.catalogItemId) ?? medicationRouteSchema.options).map(code => ({ value: code, label: routeLabel(code, zh) }))}
              onValueChange={code => { setEditDirty(true); const parsed = medicationRouteSchema.safeParse(code); setEditing(previous => previous?.value.kind === 'prescription' ? { ...previous, value: { ...previous.value, routeCode: parsed.success ? parsed.data : null } } : previous) }} />
            : field === 'indicationCode' && activeEditing.value.kind === 'laboratory'
              ? <WorkspaceSelect id={`prepared-${field}`} value={activeEditing.value.indicationCode} items={[...new Set(['clinical-evaluation', 'fever', activeEditing.value.indicationCode])].map(code => ({ value: code, label: indicationLabel(code, zh) }))}
                onValueChange={code => { setEditDirty(true); if (code !== null) setEditing(previous => previous?.value.kind === 'laboratory' ? { ...previous, value: { ...previous.value, indicationCode: code } } : previous) }} />
              : <Input value={activeEditing.fields?.[field] ?? value ?? ''} onChange={event => changeEditingField(field, event.currentTarget.value)} id={`prepared-${field}`} min={1} name={field} required type={field === 'quantity' || field === 'courseDays' ? 'number' : 'text'} />}</Field>
      })}
      {activeEditing.value.kind === 'prescription' ? <Field><FieldLabel htmlFor="prepared-instructions">{zh ? '给药说明' : 'Instructions'}</FieldLabel><Input value={activeEditing.fields?.instructions ?? activeEditing.value.instructions ?? ''} onChange={event => changeEditingField('instructions', event.currentTarget.value)} id="prepared-instructions" maxLength={240} name="instructions" /></Field> : null}
      {editError ? <p role="alert">{zh ? '请补齐有效的项目信息。' : 'Complete the item with valid values.'}</p> : null}
      {editSwitchBlocked ? <p role="alert">{zh ? '请先保留当前调整，再查看其他待开具项目。' : 'Keep the current edits before opening another pending item.'}</p> : null}
    </FieldGroup><DialogFooter><Button disabled={disabled || submitting} type="submit">{zh ? '保留本次调整' : 'Keep edits'}</Button></DialogFooter></form>}</DoctorDraftEditorScope>)
  const orderGateBlocked = kind !== 'diagnosis' && orderGate?.blocked === true
  const confirmDisabled = confirmationBlockedReason !== undefined || orderGateBlocked || inlineEditing && editDirty || !canConfirm || available.length === 0 || block !== undefined || available.some(row => needsReview(row.key) && (priceReviewChanged(row.value) || !(currentEncounter !== undefined && row.value.source === 'manual')))
  const submitSelection = (clinicalOverride?: ClinicalOverrideInput) => {
    if (confirmationContext === undefined || confirmDisabled) return
    submission.mutate({
      state: confirmationContext,
      selections: available.map(row => doctorPreparationSelectionSchema.parse(row.value)),
      view,
      recordView: recordView.current.token,
      navigation: navigation.current.token,
      rows: available,
      draftVersion,
      resolveExistingDraft,
      submissionKey,
      token: newIdempotencyKey(),
      scope,
      manualOwnership: manualOwnership.current.token,
      manualItems,
      manualRowOwners: manualRowOwners.current,
      ...(clinicalOverride === undefined ? {} : { clinicalOverride }),
    })
  }
  const pureManualStreamlined = hideCheckboxesWhenManualOnly
    && rows.length > 0
    && rows.every(row => row.value.source === 'manual' && row.pack === undefined && complete(row.value) && !preferences.unselected.includes(row.key) && preferences.removed[row.key] === undefined)
  const eligibleSelectionKeys = new Set(rows.filter(row => complete(row.value) && !needsReview(row.key)
    && (row.value.source === 'manual' || automaticReady) && rowUnavailable(row) === undefined).map(row => row.key))
  const checkedSelectionKeys = new Set(rows.filter(row => complete(row.value)
    && !preferences.unselected.includes(row.key) && preferences.removed[row.key] === undefined).map(row => row.key))
  const allSelected = checkedSelectionKeys.size > 0 && [...eligibleSelectionKeys].every(key => checkedSelectionKeys.has(key))
  const selectAll = () => update(previous => ({
    ...previous, unselected: previous.unselected.filter(key => !eligibleSelectionKeys.has(key)),
    removed: Object.fromEntries(Object.entries(previous.removed).filter(([key]) => !eligibleSelectionKeys.has(key))),
  }))
  const clearSelection = () => update(previous => ({
    ...previous, unselected: [...new Set([...previous.unselected, ...rows.map(row => row.key)])],
  }))
  const selectionDisabled = disabled || submitting || storedPreferences.failed || originalIntent.failed
    || originalIntent.value !== null || !allSelected && eligibleSelectionKeys.size === 0
  const resolvedConfirmLabel = confirmLabel
    ?? (kind === 'diagnosis'
      ? (zh ? '确认选中诊断' : 'Confirm selected diagnoses')
      : kind === 'prescription'
        ? (zh ? '开具处方' : 'Issue prescription')
        : (zh ? '开具选中项目' : 'Issue selected orders'))
  const confirmationControls = (<CardFooter className="flex flex-wrap items-center justify-between gap-3">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {confirmationBlockedReason === undefined ? null : <p className="text-xs text-muted-foreground">{confirmationBlockedReason}</p>}
      {inlineEditing && editDirty ? <p className="text-xs text-muted-foreground">{zh ? '有未保存调整，请保留后再开具。' : 'Keep the pending edits before confirming.'}</p> : null}
      <OutpatientOrderGateGuidance gate={orderGateBlocked ? orderGate : undefined} locale={locale} />
      {footerLeading}
      {pureManualStreamlined ? null : <p className="text-xs text-muted-foreground">{zh ? `已选 ${available.length} 项` : `${available.length} selected`}</p>}
    </div>
    <Button data-agent-confirm={kind === 'diagnosis' ? resolvedConfirmLabel : kind === 'prescription' ? (zh ? '正式开具处方' : 'Issue prescription') : (zh ? '开具选中项目' : 'Issue selected orders')} data-clinical-confirm-target={kind === 'diagnosis' ? 'confirm-diagnosis' : kind === 'prescription' ? 'issue-prescription' : 'issue-investigations'} data-unavailable={confirmDisabled ? '' : undefined} disabled={confirmDisabled} onClick={() => submitSelection()} type="button" variant={confirmVariant}>{resolvedConfirmLabel}（{available.length}）</Button>
  </CardFooter>)
  if (!enabled) return null
  const isDegraded = failed
  const statusLine = completedIntent ? zh ? `已完成${kind === 'diagnosis' ? '确认' : '开具'}，${recordsUpdated ? '记录已更新。' : '记录暂未刷新，请刷新查看。'}` : recordsUpdated ? 'Confirmed; records are up to date.' : 'Confirmed; refresh the records to see the result.'
    : failed ? zh ? '更新或提交未完成，草稿已保留。' : 'Update or submission failed. Your draft is preserved.'
      : undefined
  const readOnlyRows = packRows.filter(row => row.state === 'pending' && row.value === undefined)
  const displayRows = readOnlyRows.filter(row => !row.tipOnly)
  const pendingKeys = new Set(rows.map(row => row.key))
  const advisoryRows = packRows.filter(row => row.state === 'pending' && row.tipOnly
    && (row.value === undefined || !pendingKeys.has(identity(row.value)))
    && (row.diseaseName === undefined || packDiagnosis?.contains(row.diseaseName) !== true))
  const settledRows = packRows.filter(row => row.state === 'ordered' || row.state === 'resulted')
  const dismissedItems = packRows.flatMap(row => row.dismissedNoteZh === undefined ? [] : [{ id: row.key, label: row.label, note: row.dismissedNoteZh }])
  const onPackDismissed = () => {
    setDismissingKey(undefined)
    void client.invalidateQueries({ queryKey: doctorRecommendationsKey(scope, caseId, kind) })
  }
  const dismissPackRow = (key: string, row: PackSuggestionRow) => {
    const target = row.dismiss
    if (target === undefined || packDismiss.isPending) return
    packDismiss.reset()
    setDismissingKey(key)
    if (row.tipOnly) {
      packDismiss.mutate({
        cardId: target.cardId,
        ...(target.packId === null ? {} : { packId: target.packId }),
        note: zh ? '医生点击忽略专病提示' : 'Clinician dismissed the disease pack prompt.',
        reasonCode: 'recognition-ignored',
        timing: 'encounter-open',
      }, { onSuccess: onPackDismissed })
    }
  }
  const dismissFeedback = (key: string, row: PackSuggestionRow | undefined) => {
    if (dismissingKey !== key || row?.dismiss === undefined) return null
    if (row.tipOnly) {
      return packDismiss.isError ? <p className="basis-full text-xs text-destructive" role="alert">{getWorkspaceErrorMessage(packDismiss.error, workspaceMessages)}</p> : null
    }
    return <div className="basis-full">
      <PackDismissForm dismiss={packDismiss} locale={locale} onCancel={() => setDismissingKey(undefined)} target={row.dismiss} timing="encounter-open" onDone={onPackDismissed} />
    </div>
  }
  const compactSettled = itemResults === undefined && originalIntent.value === null && rows.length === 0 && displayRows.length === 0 && settledRows.length === 0 && (issuedCatalogItemIds?.size ?? 0) > 0 && !isDegraded && !pending && submissionError === null
  const renderReadOnlyRow = (row: PackSuggestionRow, support: PackPanelSupport) => {
    const addLabel = row.diseaseName !== undefined && packDiagnosis !== undefined
      ? (zh ? '加入待确认' : 'Add to diagnoses to confirm')
      : row.tipOnly && row.value !== undefined && onManualChange !== undefined
        ? (zh ? '加入待开具' : 'Add to pending orders') : undefined
    return <PackPendingRow key={row.key} locale={locale}
      action={addLabel === undefined ? null : <Button disabled={disabled || submitting || addAdvisory.isPending || packDismiss.isPending}
        onClick={() => addAdvisory.mutate({ row, scope: recordIdentity })} size="sm" type="button" variant="outline">{addLabel}</Button>}
      dismissDisabled={packDismiss.isPending || addAdvisory.isPending} onDismiss={row.dismiss === undefined ? undefined : () => dismissPackRow(row.key, row)}
      pack={support} row={row}>
      {dismissFeedback(row.key, row)}
      {addAdvisory.isError && addAdvisory.variables?.scope === recordIdentity && addAdvisory.variables.row.key === row.key
        ? <p className="basis-full text-xs text-destructive" role="alert">{getWorkspaceErrorMessage(addAdvisory.error, workspaceMessages, addAdvisory.error.message)}</p> : null}
    </PackPendingRow>
  }
  const advisories = pack === undefined || advisoryRows.length === 0 ? null : (
    <section aria-label={zh ? '专病提示' : 'Disease pack guidance'} className="min-w-0 rounded-lg border">
      <Collapsible defaultOpen key={caseId}>
        <h4>
          <CollapsibleTrigger className="group flex w-full justify-between rounded-lg px-3 py-2.5 text-sm font-semibold hover:bg-muted">
            {zh ? '专病提示' : 'Disease pack guidance'}
            <ChevronDownIcon aria-hidden="true" className="size-4 text-muted-foreground group-aria-expanded:rotate-180" />
          </CollapsibleTrigger>
        </h4>
        <CollapsiblePanel className="flex flex-col gap-2 px-3 pb-3">
          {advisoryRows.map(row => renderReadOnlyRow(row, pack))}
        </CollapsiblePanel>
      </Collapsible>
    </section>
  )
  if (compactSettled && hideWhenCompactSettled) return advisories
  const cardSurfaceClassName = isDegraded
    ? 'min-w-0 border-dashed border-warning/60 bg-warning/10'
    : surface === 'card'
      ? 'min-w-0 border bg-card shadow-xs'
      : 'min-w-0 border-info/40 bg-info/10'
  return <>
    <Card aria-label={doctorRecommendationKindTitles[kind][zh ? 0 : 1]} role="region" size="sm" className={cardSurfaceClassName} data-agent-phase="ready">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <CardTitle>{cardTitle ?? doctorRecommendationKindTitles[kind][zh ? 0 : 1]}</CardTitle>
          {cardSubtitle === undefined ? null : <p className="text-xs text-muted-foreground">{cardSubtitle}</p>}
        </div>
        <CardAction aria-label={kind === 'prescription' ? zh ? '处方操作' : 'Prescription actions' : undefined} role={kind === 'prescription' ? 'group' : undefined} className="m-0"><div className="flex flex-wrap items-center gap-1.5">
          {kind === 'prescription' && rows.length > 0 && !pureManualStreamlined ? <Button disabled={selectionDisabled} onClick={() => {
            if (selectionDisabled) return
            if (allSelected) clearSelection()
            else selectAll()
          }} size="sm" type="button" variant="ghost">{allSelected ? zh ? '取消全选' : 'Deselect all' : zh ? '全选' : 'Select all'}</Button> : null}
          {manualControls}
          {refreshRecords ? <Button aria-label={zh ? '刷新记录' : 'Refresh records'} className="h-7 gap-1 px-2 text-xs" onClick={() => { void synchronize(submission.data, submission.variables) }} size="sm" title={zh ? '刷新记录' : 'Refresh records'} type="button" variant="outline"><RefreshCwIcon data-icon="inline-start" /><span>{zh ? '刷新记录' : 'Refresh records'}</span></Button> : null}
        </div></CardAction>
      </CardHeader>
      {compactSettled ? null : <CardContent className="flex min-w-0 flex-col gap-3">
        {headerExtra}
        {originalIntent.failed || storedPreferences.failed ? <p role="alert">{zh ? '待开记录无法读取或保存，已停止新开立。请恢复浏览器存储后重试。' : 'Pending records could not be read or saved. Restore browser storage before issuing orders.'}</p> : null}
        {originalIntent.value === null ? null : <Alert><AlertTitle>{kind === 'diagnosis' ? zh ? '原确认结果待恢复' : 'Recover the original confirmation' : zh ? '原开立结果待恢复' : 'Recover the original order'}</AlertTitle><AlertDescription>
          <p>{kind === 'diagnosis' ? zh ? '整组诊断已经发出，请先核对原确认结果。恢复不会新增确认修订。' : 'The diagnosis group was submitted. Recover its original result before confirming again.' : zh ? '这些项目已经发出，请先核对原操作结果。恢复不会创建新的开立操作。' : 'These orders were submitted. Recover their original result before issuing more orders.'}</p>
          <p>{originalIntent.value.rows.map(row => row.label).join('、')}</p>
          <Button disabled={submitting || originalIntent.failed} onClick={recoverOriginal} type="button" variant="outline">{kind === 'diagnosis' ? zh ? '恢复原确认' : 'Recover original confirmation' : zh ? '恢复原开立' : 'Recover original orders'}</Button>
        </AlertDescription></Alert>}
        {statusLine === undefined ? null : <p className="text-sm font-medium" role="status">{statusLine}</p>}
        {submissionError === null ? null : extractClinicalQualityError(submissionError) !== undefined ? (
          <ClinicalQualityBanner
            error={submissionError}
            locale={locale}
            onSubmitOverride={override => submitSelection(override)}
            pending={confirmDisabled}
          />
        ) : (
          <Alert variant="destructive"><AlertDescription>{submissionMessage}</AlertDescription></Alert>
        )}
        {itemResults === undefined ? null : <section aria-label={zh ? '本次开立结果' : 'Order results'} className="flex flex-col gap-1 text-sm" role="status">
          <p>{zh ? `成功 ${itemResults.filter(item => item.status === 'succeeded').length} 项，失败 ${itemResults.filter(item => item.status === 'failed').length} 项。失败输入已保留。` : `${itemResults.filter(item => item.status === 'succeeded').length} succeeded; ${itemResults.filter(item => item.status === 'failed').length} failed. Failed inputs are preserved.`}</p>
          {itemResults.map(item => <p key={item.selectionIndex}>{submission.variables?.rows[item.selectionIndex]?.label} · {item.status === 'succeeded' ? zh ? '已开立' : 'Issued' : <>{zh ? '失败：' : 'Failed: '}{getWorkspaceErrorMessage(new ApiClientError(409, item.code, item.message, undefined, undefined, item.reason), workspaceMessages)}</>}</p>)}
        </section>}
        {rows.length === 0 ? (
          completedIntent || statusLine !== undefined || displayRows.length > 0 ? null : (
            <p className="text-xs text-muted-foreground">{emptyMessage ?? (zh ? '暂无可直接确认或开具的项目。' : 'No items are ready to confirm or issue.')}</p>
          )
        ) : <div className="flex flex-col gap-2">
          {pureManualStreamlined || kind === 'prescription' ? null : <div className="flex flex-wrap gap-2">
            <Button disabled={submitting} onClick={selectAll} size="sm" type="button" variant="ghost">{zh ? '全选可办理项目' : 'Select all eligible items'}</Button>
            <Button disabled={submitting} onClick={clearSelection} size="sm" type="button" variant="ghost">{zh ? '清空选择' : 'Clear selection'}</Button>
          </div>}
          {rows.map((row, rowIndex) => {
            const unavail = rowUnavailable(row)
            const packDismissTarget = row.pack?.dismiss !== undefined
            const rowBadge = row.pack !== undefined ? undefined : needsReview(row.key) ? (zh ? '请核对新资料' : 'Review new information') : !complete(row.value) ? (zh ? '待补充' : 'Incomplete') : row.value.source === 'manual' ? (hideManualBadge ? undefined : zh ? '已填写' : 'Entered') : !automaticReady ? (zh ? '待更新' : 'Updating') : undefined
            const rowPadding = row.value.source === 'manual' && row.pack === undefined
              ? 'px-3 py-2.5 in-data-[agent-draft-source=assistant]:pr-14'
              : 'px-3 py-2.5'
            const removeLabel = (row.pack === undefined ? undefined : packDismissLabel(row.pack, zh)) ?? (zh ? '移除' : 'Remove')
            const verifyCodes = row.pack?.itemCodes ?? (row.item?.kind === 'diagnosis' && row.item.referenceConcept !== undefined ? [row.item.referenceConcept.code] : [])
            const canManualEdit = row.value.source === 'manual' && manualKeys.has(row.key) && onManualEdit !== undefined
            const showAdjustButton = row.pack === undefined && !(hideDuplicateAdjustButton && canManualEdit && !needsReview(row.key))
            const isCleanDiagnosisCardRow = surface === 'card' && row.value.kind === 'diagnosis' && row.pack === undefined
            const canClickPromotePrimary = isCleanDiagnosisCardRow
              && row.value.kind === 'diagnosis'
              && row.value.source === 'manual'
              && row.value.role === 'secondary'
              && row.value.verificationStatus !== 'refuted'
              && onPromotePrimaryDiagnosis !== undefined
            const diagnosisCatalogItemId = row.value.kind === 'diagnosis' ? row.value.catalogItemId : ''
            return <DoctorDraftItem key={row.key} id={draftItemId(row.value)} enabled={row.value.source === 'manual' && row.pack === undefined}><div role="group" aria-label={row.label} className={unavail !== undefined ? `flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-card ${rowPadding} opacity-60` : `flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-card ${rowPadding}`}>
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {pureManualStreamlined ? null : <Checkbox aria-label={`${zh ? '选择' : 'Select '}${row.label}`} className="mt-0.5 shrink-0" checked={!preferences.unselected.includes(row.key) && preferences.removed[row.key] === undefined && complete(row.value)} disabled={!complete(row.value)} onCheckedChange={checked => update(previous => {
                  const { [row.key]: _removed, ...removed } = previous.removed
                  return { ...previous, removed: checked ? removed : previous.removed, unselected: checked ? previous.unselected.filter(key => key !== row.key) : [...previous.unselected.filter(key => key !== row.key), row.key] }
                })} />}
                <div className="min-w-0 flex-1">
                  {isCleanDiagnosisCardRow && row.value.kind === 'diagnosis' ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="w-5 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{rowIndex + 1}</span>
                      <DiagnosisRoleControl
                        canPromote={canClickPromotePrimary}
                        disabled={disabled || submitting}
                        display={row.label}
                        locale={locale}
                        onPromote={onPromotePrimaryDiagnosis === undefined ? undefined : () => onPromotePrimaryDiagnosis(diagnosisCatalogItemId)}
                        role={row.value.role}
                      />
                      <DiagnosisVerificationBadge locale={locale} status={row.value.verificationStatus} />
                      <p className="break-words text-sm font-medium" data-agent-diagnosis-entry={row.value.source === 'manual' ? '' : undefined}>{row.label}</p>
                    </div>
                  ) : (
                    <>
                      {inlineEditing && row.pack === undefined ? <Button aria-label={`${zh ? '查看待开具' : 'View pending'} ${row.label}`} className="h-auto max-w-full justify-start whitespace-normal p-0 text-left font-medium" data-agent-diagnosis-entry={row.value.source === 'manual' && kind === 'diagnosis' ? '' : undefined} data-agent-medication-name={row.value.source === 'manual' && kind === 'prescription' ? '' : undefined} onClick={() => openEditor(row)} type="button" variant="ghost">{row.label}</Button> : <p className="break-words font-medium" data-agent-diagnosis-entry={row.value.source === 'manual' && kind === 'diagnosis' ? '' : undefined} data-agent-medication-name={row.value.source === 'manual' && kind === 'prescription' ? '' : undefined}>{row.label}</p>}
                      <p className="break-words text-xs text-muted-foreground">{row.pack === undefined ? summary(row.value, zh) : row.pack.subtitle}</p>
                    </>
                  )}
                  {itemDetails?.(row.value)}
                  {unavail === undefined ? null : <p className="mt-0.5 break-words text-xs text-destructive">{unavail}</p>}
                  {pack === undefined ? null : <PackExternalVerify codes={verifyCodes} locale={locale} pack={pack} />}
                  {preferences.removed[row.key] !== undefined ? <p className="text-xs text-muted-foreground">{zh ? '已移除项目的依据或方案有变化，请核对。' : 'The evidence or plan for this removed item changed. Review it.'}</p> : conflicts.has(row.key) && needsReview(row.key) ? <p className="text-xs text-muted-foreground">{zh ? '新建议与医生填写内容不同，请核对。' : 'The new suggestion differs from your entry. Review this item.'}</p> : null}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                {row.pack === undefined ? null : <PackSourceTag purposeZh={row.pack.purposeZh} titleZh={pack?.packTitle(row.pack.packId) ?? (zh ? '专病包' : 'Disease pack')} />}
                {rowBadge === undefined ? null : <Badge variant="secondary">{rowBadge}</Badge>}
                {itemActions?.(row.value)}
                {canManualEdit ? <Button aria-label={`${zh ? (kind === 'diagnosis' ? '编辑诊断' : '编辑药品') : (kind === 'diagnosis' ? 'Edit diagnosis' : 'Edit medication')} ${row.label}`} disabled={disabled || submission.isPending} onClick={() => onManualEdit(row.value)} size="xs" type="button" variant="ghost">{hideDuplicateAdjustButton ? (zh ? '编辑' : 'Edit') : zh ? (kind === 'diagnosis' ? '编辑诊断' : '编辑药品') : (kind === 'diagnosis' ? 'Edit diagnosis' : 'Edit medication')}</Button> : null}
                {showAdjustButton ? <Button onClick={() => openEditor(row)} size="xs" type="button" variant="ghost">{needsReview(row.key) ? zh ? '核对' : 'Review' : zh ? '调整' : 'Edit'}</Button> : null}
                {row.pack !== undefined && !packDismissTarget ? null : <Button aria-label={`${removeLabel}${zh ? '' : ' '}${row.label}`} className="text-muted-foreground hover:text-destructive" disabled={disabled || submission.isPending || packDismiss.isPending} onClick={() => {
                  if (row.pack !== undefined) { dismissPackRow(row.key, row.pack); return }
                  if (row.value.source === 'manual' && manualKeys.has(row.key) && onManualRemove !== undefined) {
                    onManualRemove(row.value)
                    const automatic = visible?.items.find(item => identity(item) === row.key)
                    update(previous => ({
                      ...previous,
                      removed: automatic === undefined ? previous.removed : { ...previous.removed, [row.key]: removalSignature({ key: row.key, label: automatic.label, value: preparedSelection(automatic), item: automatic, signature: evidenceSignature(visible!, automatic) }) },
                      edits: Object.fromEntries(Object.entries(previous.edits).filter(([key]) => key !== row.key)),
                    }))
                    return
                  }
                  update(previous => ({ ...previous, removed: { ...previous.removed, [row.key]: removalSignature(baseRows.find(base => base.key === row.key) ?? row) }, edits: Object.fromEntries(Object.entries(previous.edits).filter(([key]) => key !== row.key)) }))
                }} size="xs" type="button" variant="ghost">{removeLabel}</Button>}
              </div>
              {dismissFeedback(row.key, row.pack)}
            </div></DoctorDraftItem>
          })}
        </div>}
        {pack === undefined ? null : displayRows.map(row => renderReadOnlyRow(row, pack))}
        {pack === undefined ? null : <PackSettledRows locale={locale} pack={pack} rows={settledRows} />}
        {dismissedItems.map(item => <PackDismissedLine data-pack-dismissed="" key={item.id} label={item.label} locale={locale} note={item.note} />)}
        {!rolesValid && available.length > 0 ? <p className="text-xs text-muted-foreground">{zh ? '请核对主次诊断，保留一条主诊断。' : 'Review the diagnosis roles and keep one primary diagnosis.'}</p> : null}
        {block === undefined || rows.some(row => rowUnavailable(row) === block) ? null : <p className="text-xs text-muted-foreground">{block}</p>}
      </CardContent>}
      {pendingDetailVisible || compactSettled ? null : confirmationControls}
    </Card>
    {advisories}
    {inlineEditing ? orderDetails.host === null || activeEditing === undefined ? null : createPortal(
      <section aria-label={zh ? '待开具项目详情' : 'Pending item details'} className="flex min-w-0 flex-col gap-4 rounded-lg border p-4">
        <h4 className="font-semibold">{activeEditing.label}</h4>
        {itemDetails?.(activeEditing.value)}
        {adjustmentForm}
        <p className="text-xs text-muted-foreground">{zh ? '确认或开具作用于左侧已勾选项目；有修改时请先保留调整。' : 'Confirmation applies to the selected items on the left. Keep edits before confirming.'}</p>
        {pendingDetailVisible ? confirmationControls : null}
      </section>, orderDetails.host,
    ) : <Dialog open={activeEditing !== undefined} onOpenChange={open => { if (!open) setEditing(undefined) }}><DialogContent><DialogHeader><DialogTitle>{zh ? '调整项目' : 'Edit item'}</DialogTitle><DialogDescription>{activeEditing?.label}</DialogDescription></DialogHeader>
      {adjustmentForm}
    </DialogContent></Dialog>}
  </>
}
