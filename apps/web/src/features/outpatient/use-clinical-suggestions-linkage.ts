import type { DoctorCaseSection } from '@clinmesh/contracts/agent'
import {
  ambientClinicalDocumentFieldKeySchema,
  type AmbientClinicalDocumentFieldKey,
} from '@clinmesh/contracts/agent-sessions'
import { doctorManualInvestigationDraftSchema } from '@clinmesh/contracts/doctor-recommendations'
import {
  prescriptionDraftContentSchema,
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type DiagnosisDraftEntry,
  type DoctorCaseDetail,
  type PrescriptionDraftItem,
} from '@clinmesh/contracts/his'
import {
  reviewedInvestigationServiceSchema,
  type ReviewedInvestigationService,
} from '@clinmesh/contracts/investigation-billing'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { deriveReferenceMedicationRoutes } from '@clinmesh/core/medication-safety'
import { useEffect, useMemo } from 'react'
import { reviewedInvestigationService } from '../billing-drg/index.ts'
import {
  useClinicalSuggestionsBridgeStore,
  type CenterDiagnosisDraftEntrySummary,
  type CenterPrescriptionDraftItemSummary,
  type SuggestionUndoSnapshot,
} from '../../shell/clinical-suggestions-bridge.ts'
import { useConsultationAmbientStore } from '../../shell/consultation-ambient-store.ts'
import { createWorkingClinicalDocument } from './clinical-document-content.ts'
import { emptyAuxiliaryExamination } from './imaging-report-summary.ts'
import { sortDiagnosesPrimaryFirst } from './diagnosis-role-control.tsx'
import { useDiagnosisDraft, type DiagnosisDraftLine } from './diagnosis-draft-storage.ts'
import type { InvestigationCategory } from './doctor-case-support.tsx'
import {
  OUTPATIENT_INVESTIGATION_DRAFT_LIMIT,
  useManualExaminationDrafts,
  useManualInvestigationDrafts,
  useOrderSetExamDraft,
} from './investigation-draft-storage.ts'
import { usePrescriptionDraft, type PrescriptionDraftLine } from './prescription-draft-storage.ts'

function sanitizeDraftText(value: string | undefined, fallback: string, maxLen: number): string {
  const cleaned = (value ?? '').trim()
  const base = cleaned.length > 0 ? cleaned : fallback.trim()
  return base.slice(0, maxLen)
}

function sanitizeReviewedService(
  value: ReviewedInvestigationService | undefined,
): ReviewedInvestigationService | undefined {
  if (value === undefined) return undefined
  const parsed = reviewedInvestigationServiceSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export interface UseClinicalSuggestionsLinkageInput {
  readonly activeCaseId: string | undefined
  readonly detail: DoctorCaseDetail | undefined
  readonly catalog: ClinicalCatalog | undefined
  readonly pageScope: string
  readonly currentClinicalDocument: ClinicalDocumentContent | undefined
  readonly setWorkingClinicalDocuments: React.Dispatch<React.SetStateAction<Record<string, ClinicalDocumentContent>>>
  readonly saveDocumentDraft: (input: { caseId: string; document: ClinicalDocumentContent }) => void
  readonly saveCaseDiagnosis: (input: { caseId: string; entries: DiagnosisDraftEntry[] }) => void
  readonly savePrescription: (input: { caseId: string; items: PrescriptionDraftItem[] }) => void
  readonly removePrescriptionDraft: (input: { caseId: string }) => void
  readonly setActiveCaseSection: (section: DoctorCaseSection) => void
  readonly selectInvestigation: (category: InvestigationCategory, requestId?: string, reportId?: string) => void
}

/**
 * Bidirectional 4-domain linkage between the right-rail Smart Suggestions pane and
 * the middle outpatient workspace (EMR 12 fields, Diagnosis, Lab/Imaging/Pathology/Exam, Prescription).
 *
 * Keeps zero cross-feature imports by communicating exclusively via `shell/clinical-suggestions-bridge.ts`,
 * `shell/consultation-ambient-store.ts`, and existing `sessionStorage` draft hooks.
 */
export function useClinicalSuggestionsLinkage({
  activeCaseId,
  detail,
  catalog,
  pageScope,
  currentClinicalDocument,
  setWorkingClinicalDocuments,
  saveDocumentDraft,
  saveCaseDiagnosis,
  savePrescription,
  removePrescriptionDraft,
  setActiveCaseSection,
  selectInvestigation,
}: UseClinicalSuggestionsLinkageInput): void {
  const caseId = detail?.caseId ?? activeCaseId
  const encounterId = detail?.encounter.id
  const canWrite = Boolean(
    detail !== undefined
    && detail.encounter.status === 'in-progress'
    && detail.status !== 'awaiting-doctor',
  )

  const diagnosisScope = caseId !== undefined
    ? JSON.stringify([pageScope, caseId, encounterId, 'diagnosis'])
    : ''
  const labScope = caseId !== undefined
    ? JSON.stringify([pageScope, caseId, encounterId, 'laboratory'])
    : ''
  const imagingScope = caseId !== undefined
    ? JSON.stringify([pageScope, caseId, encounterId, 'imaging'])
    : ''
  const pathologyScope = caseId !== undefined
    ? JSON.stringify([pageScope, caseId, encounterId, 'pathology'])
    : ''
  const examinationScope = caseId !== undefined
    ? JSON.stringify([pageScope, caseId, encounterId, 'examination'])
    : ''
  const prescriptionScope = caseId !== undefined
    ? JSON.stringify([pageScope, caseId, encounterId, 'prescription'])
    : ''

  const initialDiagnosisEntries = useMemo<DiagnosisDraftLine[]>(
    () => sortDiagnosesPrimaryFirst(
      (detail?.diagnosis?.draft?.entries ?? []).map((entry, index) => ({
        ...entry,
        key: `saved-${index}`,
        note: entry.note ?? '',
        verificationStatus: entry.verificationStatus,
      })),
    ),
    [detail?.diagnosis?.draft?.entries],
  )

  const initialPrescriptionItems = useMemo<PrescriptionDraftLine[]>(
    () => (detail?.medicationConclusion?.draft?.items ?? []).map(item => ({
      ...item,
      key: `saved:${item.catalogItemId}`,
    })),
    [detail?.medicationConclusion?.draft?.items],
  )
  const initialPrescriptionMode: 'prescription' | 'no-medication' =
    detail?.medicationConclusion?.noMedication === undefined ? 'prescription' : 'no-medication'

  const diagnosisDraft = useDiagnosisDraft(diagnosisScope, initialDiagnosisEntries)
  const labDrafts = useManualInvestigationDrafts(labScope, 'laboratory')
  const imagingDrafts = useManualInvestigationDrafts(imagingScope, 'imaging')
  const pathologyDrafts = useManualInvestigationDrafts(pathologyScope, 'pathology')
  const examinationDrafts = useManualExaminationDrafts(examinationScope)
  const examDraft = useOrderSetExamDraft(caseId ?? '', encounterId ?? '')
  const prescriptionDraft = usePrescriptionDraft(
    prescriptionScope,
    initialPrescriptionItems,
    initialPrescriptionMode,
  )

  // 1. Live mirror of browser-local center drafts into the bridge store for instant reverse sync.
  useEffect(() => {
    if (caseId === undefined || detail === undefined) return
    const emrFields: Partial<Record<AmbientClinicalDocumentFieldKey, string>> = {}
    if (currentClinicalDocument !== undefined) {
      for (const field of ambientClinicalDocumentFieldKeySchema.options) {
        emrFields[field] = currentClinicalDocument[field] ?? ''
      }
    }

    const diagnosisEntries: CenterDiagnosisDraftEntrySummary[] = diagnosisDraft.value.entries.map(entry => ({
      catalogItemId: entry.catalogItemId,
      role: entry.role,
      verificationStatus: entry.verificationStatus,
      note: entry.note ?? '',
    }))

    const labIds = new Set<string>(
      labDrafts.rows.flatMap(r => (r.value.kind === 'laboratory' ? [r.value.catalogItemId] : [])),
    )
    if (detail.laboratoryRequests?.draft?.catalogItemId) {
      labIds.add(detail.laboratoryRequests.draft.catalogItemId)
    }

    const imgIds = new Set<string>(
      imagingDrafts.rows.flatMap(r => (r.value.kind === 'imaging' ? [r.value.serviceId] : [])),
    )
    if (detail.imagingRequests?.draft?.service.id) {
      imgIds.add(detail.imagingRequests.draft.service.id)
    }

    const pathIds = new Set<string>(
      pathologyDrafts.rows.flatMap(r => (r.value.kind === 'pathology' ? [r.value.serviceId] : [])),
    )
    if (detail.pathologyRequests?.draft?.service.id) {
      pathIds.add(detail.pathologyRequests.draft.service.id)
    }

    const examIds = new Set<string>(
      examinationDrafts.rows.map(row => row.value.serviceId),
    )
    if (examDraft.value?.serviceId) {
      examIds.add(examDraft.value.serviceId)
    }
    if (detail.examinationRequests?.draft?.service.id) {
      examIds.add(detail.examinationRequests.draft.service.id)
    }

    const prescriptionItems: CenterPrescriptionDraftItemSummary[] = prescriptionDraft.value.items.map(item => ({
      catalogItemId: item.catalogItemId,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      routeCode: item.routeCode,
      courseDays: item.courseDays,
      quantity: item.quantity,
      sourceTrack: item.referenceProduct !== undefined ? 'reference' : 'hospital',
    }))

    useClinicalSuggestionsBridgeStore.getState().updateCenterDraftSlice(caseId, {
      emrFields,
      diagnosisEntries,
      investigationIds: {
        laboratory: [...labIds],
        imaging: [...imgIds],
        pathology: [...pathIds],
        examination: [...examIds],
      },
      prescriptionItems,
      prescriptionMode: prescriptionDraft.value.mode,
    })
  }, [
    caseId,
    currentClinicalDocument,
    detail,
    diagnosisDraft.value.entries,
    examDraft.value,
    examinationDrafts.rows,
    imagingDrafts.rows,
    labDrafts.rows,
    pathologyDrafts.rows,
    prescriptionDraft.value.items,
    prescriptionDraft.value.mode,
  ])

  // 2. Consume Locate requests from right-rail Suggestions pane
  const pendingLocateRequest = useClinicalSuggestionsBridgeStore(s => s.pendingLocateRequest)
  useEffect(() => {
    if (pendingLocateRequest === null || caseId === undefined || pendingLocateRequest.caseId !== caseId) return
    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.clearLocateSuggestion(pendingLocateRequest.nonce)

    if (pendingLocateRequest.domain === 'record') {
      setActiveCaseSection('record')
      useConsultationAmbientStore.getState().requestLocateTarget(
        caseId,
        'record',
        pendingLocateRequest.field,
      )
    } else if (pendingLocateRequest.domain === 'diagnosis') {
      setActiveCaseSection('diagnosis')
    } else if (pendingLocateRequest.domain === 'investigation') {
      setActiveCaseSection('laboratory')
      selectInvestigation(pendingLocateRequest.subKind ?? 'laboratory')
    } else if (pendingLocateRequest.domain === 'prescription') {
      setActiveCaseSection('prescription')
    }

    if (pendingLocateRequest.targetId !== undefined) {
      bridge.setFlashingCenterTarget({
        caseId,
        domain: pendingLocateRequest.domain,
        targetId: pendingLocateRequest.targetId,
      })
    }
  }, [caseId, pendingLocateRequest, selectInvestigation, setActiveCaseSection])

  // 3. Consume Apply (Accept) requests in atomic per-domain batches so multi-item auto-accept never collides on draftVersion
  const pendingApplyQueue = useClinicalSuggestionsBridgeStore(s => s.pendingApplyQueue)
  useEffect(() => {
    if (pendingApplyQueue.length === 0 || caseId === undefined || detail === undefined) return
    const batch = pendingApplyQueue.filter(req => req.caseId === caseId)
    if (batch.length === 0) return

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    if (!canWrite) {
      // Only discard queued applies once the encounter is no longer active; keep them if waiting for in-progress transition.
      if (detail.encounter.status !== 'in-progress') {
        for (const req of batch) {
          bridge.consumeApplyRequest(req.nonce)
        }
      }
      return
    }
    for (const req of batch) {
      bridge.consumeApplyRequest(req.nonce)
    }

    let nextDoc: ClinicalDocumentContent | undefined
    let lastFlashedField: AmbientClinicalDocumentFieldKey | undefined

    let nextDiagEntries: DiagnosisDraftLine[] | undefined
    let diagChanged = false
    const diagSnapshots: Array<{ id: string; snapshot: Extract<SuggestionUndoSnapshot, { kind: 'diagnosis' }> }> = []

    let nextLabRows = labDrafts.rows
    let labChanged = false
    const labSnapshots: Array<{ id: string; catalogItemId: string }> = []

    let nextImagingRows = imagingDrafts.rows
    let imagingChanged = false
    const imagingSnapshots: Array<{ id: string; catalogItemId: string }> = []

    let nextPathologyRows = pathologyDrafts.rows
    let pathologyChanged = false
    const pathologySnapshots: Array<{ id: string; catalogItemId: string }> = []

    let nextExamRows = examinationDrafts.rows
    let examChanged = false
    const examSnapshots: Array<{ id: string; catalogItemId: string }> = []

    let nextRxItems: PrescriptionDraftLine[] | undefined
    let rxChanged = false
    const rxPreviousMode = prescriptionDraft.value.mode
    const rxSnapshots: Array<{ id: string; snapshot: Extract<SuggestionUndoSnapshot, { kind: 'prescription' }> }> = []

    const initialAiDiagSnapshots = Object.values(bridge.undoSnapshotsByCaseId[caseId] ?? {})
      .filter((snap): snap is Extract<SuggestionUndoSnapshot, { kind: 'diagnosis' }> => snap.kind === 'diagnosis')
    const confirmedEntriesById = new Map(
      (detail.diagnosis?.confirmation?.entries ?? []).map(entry => [entry.catalogItemId, entry]),
    )
    const confirmedPrimaryEntry = (detail.diagnosis?.confirmation?.entries ?? []).find(
      entry => entry.role === 'primary',
    )
    const initialHumanDiagIds = new Set<string>(
      diagnosisDraft.value.entries
        .filter((entry) => {
          const matchedAiSnap = initialAiDiagSnapshots.find(snap => snap.catalogItemId === entry.catalogItemId)
          if (matchedAiSnap !== undefined) {
            return (
              entry.role !== matchedAiSnap.appliedRole
              || entry.verificationStatus !== matchedAiSnap.appliedVerificationStatus
              || entry.note.trim() !== matchedAiSnap.appliedNote.trim()
            )
          }
          // An unmodified entry copied from the prior confirmed version (e.g. seeded when
          // a secondary diagnosis was auto-staged) is NOT a manual clinician draft edit.
          const confirmedMatch = confirmedEntriesById.get(entry.catalogItemId)
          if (
            confirmedMatch !== undefined
            && entry.role === confirmedMatch.role
            && entry.verificationStatus === confirmedMatch.verificationStatus
            && entry.note.trim() === (confirmedMatch.note ?? '').trim()
          ) {
            return false
          }
          return true
        })
        .map(entry => entry.catalogItemId),
    )

    const orderedBatch = batch.toSorted((a, b) => {
      const aPrimary = a.suggestion.domain === 'diagnosis' && a.suggestion.role === 'primary' ? 0 : 1
      const bPrimary = b.suggestion.domain === 'diagnosis' && b.suggestion.role === 'primary' ? 0 : 1
      return aPrimary - bPrimary
    })

    for (const next of orderedBatch) {
      const sug = next.suggestion
      const isAutoApply = next.autoApply === true

      // Domain 1: Structured 12-field EMR Record (supports both pre-sign draft AND post-sign revision draft!)
      if (sug.domain === 'record') {
        const liveHumanEditedFields = useConsultationAmbientStore.getState().humanEditedFieldsByCaseId[caseId] ?? []
        if (isAutoApply && liveHumanEditedFields.includes(sug.field)) {
          bridge.setOptimisticStatus(caseId, sug.id, null)
          continue
        }
        const baseDoc = nextDoc ?? currentClinicalDocument ?? createWorkingClinicalDocument(detail)
        const previousValue = baseDoc[sug.field] ?? ''
        const previousTrim = previousValue.trim()
        const proposedTrim = sug.proposedValue.trim()
        const isEmptyOrPlaceholder = previousTrim.length === 0
          || (sug.field === 'auxiliaryExamination' && previousTrim === emptyAuxiliaryExamination)
        const effectiveMode = next.conflictResolution
          ?? sug.mode
          ?? (sug.field === 'auxiliaryExamination' && !isEmptyOrPlaceholder ? 'append' : 'replace')
        const appliedValue = effectiveMode === 'append' && !isEmptyOrPlaceholder
          ? (previousTrim.includes(proposedTrim) ? previousTrim : `${previousTrim}\n${proposedTrim}`)
          : proposedTrim
        nextDoc = {
          ...baseDoc,
          [sug.field]: appliedValue,
        }
        bridge.setUndoSnapshot(caseId, sug.id, {
          kind: 'record',
          field: sug.field,
          previousValue,
          appliedValue,
        })
        lastFlashedField = sug.field
        continue
      }

      // Domain 2: Clinical Diagnosis Draft (supports both adding new diagnoses & upgrading existing provisional -> confirmed!)
      if (sug.domain === 'diagnosis') {
        const seededFromConfirmation: DiagnosisDraftLine[] = nextDiagEntries ?? (
          diagnosisDraft.value.entries.length === 0 && (detail.diagnosis?.confirmation?.entries.length ?? 0) > 0
            ? sortDiagnosesPrimaryFirst(
                detail.diagnosis!.confirmation!.entries.map((entry, index) => ({
                  catalogItemId: entry.catalogItemId,
                  key: `confirmed-${index}`,
                  role: entry.role,
                  verificationStatus: entry.verificationStatus,
                  note: entry.note ?? '',
                  snapshotCode: entry.code,
                  snapshotDisplay: entry.display,
                  ...(entry.referenceConcept !== undefined ? { referenceConcept: entry.referenceConcept } : {}),
                })),
              )
            : diagnosisDraft.value.entries
        )

        const existingEntry = seededFromConfirmation.find(entry => entry.catalogItemId === sug.catalogItemId)
        const catalogEntry = catalog?.diagnoses.find(item => item.id === sug.catalogItemId)
        const existingPrimary = seededFromConfirmation.find(entry => entry.role === 'primary')
        // An existing primary diagnosis can be upgraded & replaced (Option A: remove old preliminary
        // primary from revision draft, keeping version history intact) ONLY when:
        // 1. It is NOT a clinician-authored/edited entry in the current draft, AND
        // 2. It is a preliminary/unconfirmed primary (either in draft or in the prior confirmation
        //    before temporary lifecycle auto-confirmation).
        const isUneditedPreliminaryPrimary =
          existingPrimary !== undefined
          && !initialHumanDiagIds.has(existingPrimary.catalogItemId)
          && (
            existingPrimary.verificationStatus !== 'confirmed'
            || (
              confirmedPrimaryEntry !== undefined
              && confirmedPrimaryEntry.catalogItemId === existingPrimary.catalogItemId
              && confirmedPrimaryEntry.verificationStatus !== 'confirmed'
            )
          )
        const isConfirmedUpgradeOverPreliminary =
          sug.role === 'primary'
          && sug.verificationStatus === 'confirmed'
          && existingPrimary !== undefined
          && existingPrimary.catalogItemId !== sug.catalogItemId
          && isUneditedPreliminaryPrimary

        if (existingEntry !== undefined) {
          const isHumanDraftEntry = initialHumanDiagIds.has(existingEntry.catalogItemId)
          const hasOtherPrimary = existingPrimary !== undefined
            && existingPrimary.catalogItemId !== existingEntry.catalogItemId
          // Self-heal case: if a confirmed-primary AI suggestion was previously auto-staged as
          // secondary (e.g. before Option A fix or after page reload) with exact matching status
          // and note while the prior preliminary primary remains unedited, allow upgrading it.
          const isPreviouslyDemotedAiUpgrade =
            isConfirmedUpgradeOverPreliminary
            && existingEntry.role === 'secondary'
            && existingEntry.verificationStatus === sug.verificationStatus
            && existingEntry.note.trim() === (sug.note ?? '').trim()
          const canUpgradeToConfirmedPrimary =
            isConfirmedUpgradeOverPreliminary && (!isHumanDraftEntry || isPreviouslyDemotedAiUpgrade)
          const effectiveRole: 'primary' | 'secondary' = isAutoApply
            ? (canUpgradeToConfirmedPrimary
                ? 'primary'
                : (isHumanDraftEntry || (sug.role === 'primary' && hasOtherPrimary)
                    ? existingEntry.role
                    : (sug.role === 'primary' ? 'primary' : existingEntry.role)))
            : (sug.role === 'primary' ? 'primary' : existingEntry.role)
          const effectiveStatus = isAutoApply && isHumanDraftEntry && !isPreviouslyDemotedAiUpgrade
            ? existingEntry.verificationStatus
            : effectiveRole === 'primary' && sug.verificationStatus === 'refuted'
              ? 'provisional'
              : existingEntry.verificationStatus === 'confirmed'
                && (sug.verificationStatus === 'provisional' || sug.verificationStatus === 'unconfirmed')
                ? 'confirmed'
                : sug.verificationStatus
          const existingNoteTrimmed = existingEntry.note.trim()
          const suggestedNoteTrimmed = sug.note?.trim() ?? ''
          const effectiveNote = isAutoApply
            ? (existingNoteTrimmed.length > 0
                ? existingEntry.note
                : (suggestedNoteTrimmed.length > 0 ? suggestedNoteTrimmed : existingEntry.note))
            : (suggestedNoteTrimmed.length > 0 ? suggestedNoteTrimmed : existingEntry.note)

          if (
            isAutoApply
            && effectiveRole === existingEntry.role
            && effectiveStatus === existingEntry.verificationStatus
            && effectiveNote === existingEntry.note
          ) {
            bridge.setUndoSnapshot(caseId, sug.id, {
              kind: 'diagnosis',
              catalogItemId: sug.catalogItemId,
              previousEntry: {
                role: existingEntry.role,
                verificationStatus: existingEntry.verificationStatus,
                note: existingEntry.note,
              },
              appliedRole: existingEntry.role,
              appliedVerificationStatus: existingEntry.verificationStatus,
              appliedNote: existingEntry.note,
            })
            continue
          }

          const shouldRemoveSupersededPrimary =
            effectiveRole === 'primary' && hasOtherPrimary && isConfirmedUpgradeOverPreliminary
          const demotedPrimaryCatalogItemId =
            !shouldRemoveSupersededPrimary
            && effectiveRole === 'primary'
            && existingPrimary !== undefined
            && existingPrimary.catalogItemId !== existingEntry.catalogItemId
              ? existingPrimary.catalogItemId
              : undefined
          const replacedPrimaryEntry = shouldRemoveSupersededPrimary && existingPrimary !== undefined
            ? {
                catalogItemId: existingPrimary.catalogItemId,
                role: existingPrimary.role,
                verificationStatus: existingPrimary.verificationStatus,
                note: existingPrimary.note,
                ...(existingPrimary.snapshotCode !== undefined ? { snapshotCode: existingPrimary.snapshotCode } : {}),
                ...(existingPrimary.snapshotDisplay !== undefined ? { snapshotDisplay: existingPrimary.snapshotDisplay } : {}),
                ...(existingPrimary.referenceConcept !== undefined ? { referenceConcept: existingPrimary.referenceConcept } : {}),
              }
            : undefined

          nextDiagEntries = sortDiagnosesPrimaryFirst(
            seededFromConfirmation
              .filter(entry => !(shouldRemoveSupersededPrimary && entry.catalogItemId === existingPrimary?.catalogItemId))
              .map((entry) => {
                if (entry.catalogItemId === sug.catalogItemId) {
                  return {
                    ...entry,
                    role: effectiveRole,
                    verificationStatus: effectiveStatus,
                    note: effectiveNote,
                    ...(sug.code !== undefined || catalogEntry?.code !== undefined
                      ? { snapshotCode: sug.code ?? catalogEntry?.code }
                      : {}),
                    snapshotDisplay: sug.display || entry.snapshotDisplay,
                    ...(sug.referenceConcept !== undefined ? { referenceConcept: sug.referenceConcept } : {}),
                  }
                }
                if (effectiveRole === 'primary' && entry.role === 'primary') {
                  return { ...entry, role: 'secondary' as const }
                }
                return entry
              }),
          )
          diagChanged = true
          diagSnapshots.push({
            id: sug.id,
            snapshot: {
              kind: 'diagnosis',
              catalogItemId: sug.catalogItemId,
              ...(demotedPrimaryCatalogItemId !== undefined ? { demotedPrimaryCatalogItemId } : {}),
              ...(replacedPrimaryEntry !== undefined ? { replacedPrimaryEntry } : {}),
              previousEntry: {
                role: existingEntry.role,
                verificationStatus: existingEntry.verificationStatus,
                note: existingEntry.note,
              },
              appliedRole: effectiveRole,
              appliedVerificationStatus: effectiveStatus,
              appliedNote: effectiveNote,
            },
          })
          continue
        }

        const shouldRemoveSupersededPrimary = isConfirmedUpgradeOverPreliminary
        if (seededFromConfirmation.length >= 8 && !shouldRemoveSupersededPrimary) continue
        // Protect clinician-authored or already-confirmed primary diagnoses from being hijacked
        // during auto-apply (appending AI suggestion as secondary instead), while allowing a
        // post-report confirmed primary diagnosis to cleanly upgrade and replace an unedited
        // preliminary primary diagnosis (Option A: remove superseded preliminary from draft).
        const preserveExistingPrimary =
          isAutoApply
          && sug.role === 'primary'
          && existingPrimary !== undefined
          && !isConfirmedUpgradeOverPreliminary
        const effectiveRole: 'primary' | 'secondary' = preserveExistingPrimary
          ? 'secondary'
          : (sug.role === 'primary' || seededFromConfirmation.length === 0 ? 'primary' : 'secondary')
        const demotedPrimaryCatalogItemId =
          !shouldRemoveSupersededPrimary
          && effectiveRole === 'primary'
          && existingPrimary !== undefined
            ? existingPrimary.catalogItemId
            : undefined
        const replacedPrimaryEntry = shouldRemoveSupersededPrimary && existingPrimary !== undefined
          ? {
              catalogItemId: existingPrimary.catalogItemId,
              role: existingPrimary.role,
              verificationStatus: existingPrimary.verificationStatus,
              note: existingPrimary.note,
              ...(existingPrimary.snapshotCode !== undefined ? { snapshotCode: existingPrimary.snapshotCode } : {}),
              ...(existingPrimary.snapshotDisplay !== undefined ? { snapshotDisplay: existingPrimary.snapshotDisplay } : {}),
              ...(existingPrimary.referenceConcept !== undefined ? { referenceConcept: existingPrimary.referenceConcept } : {}),
            }
          : undefined
        const effectiveStatus = effectiveRole === 'primary' && sug.verificationStatus === 'refuted'
          ? 'provisional'
          : sug.verificationStatus
        const newLine: DiagnosisDraftLine = {
          catalogItemId: sug.catalogItemId,
          key: globalThis.crypto.randomUUID(),
          role: effectiveRole,
          verificationStatus: effectiveStatus,
          note: sug.note ?? '',
          ...(sug.code !== undefined || catalogEntry?.code !== undefined
            ? { snapshotCode: sug.code ?? catalogEntry?.code }
            : {}),
          snapshotDisplay: sug.display,
          ...(sug.referenceConcept !== undefined ? { referenceConcept: sug.referenceConcept } : {}),
        }
        nextDiagEntries = sortDiagnosesPrimaryFirst([
          ...seededFromConfirmation
            .filter(entry => !(shouldRemoveSupersededPrimary && entry.catalogItemId === existingPrimary?.catalogItemId))
            .map(entry => (
              effectiveRole === 'primary' && entry.role === 'primary'
                ? { ...entry, role: 'secondary' as const }
                : entry
            )),
          newLine,
        ])
        diagChanged = true
        diagSnapshots.push({
          id: sug.id,
          snapshot: {
            kind: 'diagnosis',
            catalogItemId: sug.catalogItemId,
            ...(demotedPrimaryCatalogItemId !== undefined ? { demotedPrimaryCatalogItemId } : {}),
            ...(replacedPrimaryEntry !== undefined ? { replacedPrimaryEntry } : {}),
            appliedRole: effectiveRole,
            appliedVerificationStatus: effectiveStatus,
            appliedNote: sug.note ?? '',
          },
        })
        continue
      }

      // Domain 3: Investigations (Lab / Imaging / Pathology / Examination)
      if (sug.domain === 'investigation') {
        if (sug.subKind === 'laboratory') {
          if (nextLabRows.some(r => r.value.kind === 'laboratory' && r.value.catalogItemId === sug.catalogItemId)) {
            continue
          }
          if (nextLabRows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) continue
          const catalogLab = catalog?.laboratory.find(item => item.id === sug.catalogItemId)
          const resolvedReviewed = sanitizeReviewedService(
            sug.reviewedService?.outpatientBilling != null
              ? sug.reviewedService
              : (reviewedInvestigationService(catalogLab) ?? sug.reviewedService),
          )
          const candidateValue = {
            source: 'manual' as const,
            kind: 'laboratory' as const,
            catalogItemId: sanitizeDraftText(sug.catalogItemId, sug.catalogItemId, 256),
            indicationCode: sanitizeDraftText(sug.indicationCode, 'clinical-evaluation', 64),
            ...(resolvedReviewed !== undefined ? { reviewedService: resolvedReviewed } : {}),
          }
          const parsedRow = doctorManualInvestigationDraftSchema.safeParse(candidateValue)
          if (!parsedRow.success || parsedRow.data.kind !== 'laboratory') continue
          nextLabRows = [
            ...nextLabRows,
            {
              label: sanitizeDraftText(catalogLab?.nameZh ?? sug.display, sug.catalogItemId, 500),
              value: parsedRow.data,
            },
          ]
          labChanged = true
          labSnapshots.push({ id: sug.id, catalogItemId: sug.catalogItemId })
          continue
        }
        if (sug.subKind === 'imaging') {
          if (nextImagingRows.some(r => r.value.kind === 'imaging' && r.value.serviceId === sug.catalogItemId)) {
            continue
          }
          if (nextImagingRows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) continue
          const resolvedReviewed = sanitizeReviewedService(sug.reviewedService)
          const candidateValue = {
            source: 'manual' as const,
            kind: 'imaging' as const,
            serviceId: sanitizeDraftText(sug.catalogItemId, sug.catalogItemId, 256),
            indication: sanitizeDraftText(sug.indication ?? sug.rationale, sug.display, 500),
            ...(resolvedReviewed !== undefined ? { reviewedService: resolvedReviewed } : {}),
          }
          const parsedRow = doctorManualInvestigationDraftSchema.safeParse(candidateValue)
          if (!parsedRow.success || parsedRow.data.kind !== 'imaging') continue
          nextImagingRows = [
            ...nextImagingRows,
            {
              label: sanitizeDraftText(sug.display, sug.catalogItemId, 500),
              value: parsedRow.data,
            },
          ]
          imagingChanged = true
          imagingSnapshots.push({ id: sug.id, catalogItemId: sug.catalogItemId })
          continue
        }
        if (sug.subKind === 'pathology') {
          if (nextPathologyRows.some(r => r.value.kind === 'pathology' && r.value.serviceId === sug.catalogItemId)) {
            continue
          }
          if (nextPathologyRows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) continue
          const resolvedReviewed = sanitizeReviewedService(sug.reviewedService)
          const candidateValue = {
            source: 'manual' as const,
            kind: 'pathology' as const,
            serviceId: sanitizeDraftText(sug.catalogItemId, sug.catalogItemId, 256),
            sourceProcedureReference: sanitizeDraftText(sug.sourceProcedureReference, '门诊取材标本', 512),
            purpose: sanitizeDraftText(sug.purpose ?? sug.indication, sug.display, 500),
            ...(resolvedReviewed !== undefined ? { reviewedService: resolvedReviewed } : {}),
          }
          const parsedRow = doctorManualInvestigationDraftSchema.safeParse(candidateValue)
          if (!parsedRow.success || parsedRow.data.kind !== 'pathology') continue
          nextPathologyRows = [
            ...nextPathologyRows,
            {
              label: sanitizeDraftText(sug.display, sug.catalogItemId, 500),
              value: parsedRow.data,
            },
          ]
          pathologyChanged = true
          pathologySnapshots.push({ id: sug.id, catalogItemId: sug.catalogItemId })
          continue
        }
        // Functional Examination (multi-item persistent pending list, aligned with Lab / Imaging / Pathology!)
        if (nextExamRows.some(row => row.value.serviceId === sug.catalogItemId)) {
          continue
        }
        if (nextExamRows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) continue
        const resolvedReviewed = sanitizeReviewedService(sug.reviewedService)
        nextExamRows = [
          ...nextExamRows,
          {
            label: sanitizeDraftText(sug.display, sug.catalogItemId, 500),
            value: {
              serviceId: sanitizeDraftText(sug.catalogItemId, sug.catalogItemId, 512),
              indication: sanitizeDraftText(sug.indication ?? sug.rationale, sug.display, 500),
              ...(resolvedReviewed !== undefined ? { reviewedService: resolvedReviewed } : {}),
            },
          },
        ]
        examChanged = true
        examSnapshots.push({ id: sug.id, catalogItemId: sug.catalogItemId })
        continue
      }

      // Domain 4: Prescription Draft
      if (sug.domain === 'prescription') {
        const activeRx = detail.medicationConclusion?.prescription
        const hasActivePrescription = activeRx !== undefined && activeRx.status !== 'withdrawn'
        if (hasActivePrescription || detail.medicationConclusion?.noMedication !== undefined) {
          bridge.setOptimisticStatus(caseId, sug.id, null)
          continue
        }
        if (isAutoApply && prescriptionDraft.value.mode === 'no-medication') {
          bridge.setOptimisticStatus(caseId, sug.id, null)
          continue
        }
        const currentItems = nextRxItems ?? prescriptionDraft.value.items
        if (currentItems.some(item => item.catalogItemId === sug.catalogItemId)) continue
        if (currentItems.length >= 8) continue
        // Refuse stale/broken suggestions that reference an unknown catalog ID without a hydrated referenceProduct
        const existsInHospitalCatalog = catalog === undefined
          || catalog.medications.some(item => item.id === sug.catalogItemId)
        if (sug.referenceProduct === undefined && !existsInHospitalCatalog) {
          bridge.setOptimisticStatus(caseId, sug.id, null)
          continue
        }
        const suggestionTrack = sug.referenceProduct !== undefined ? 'reference' : 'hospital'
        if (currentItems.length > 0) {
          const existingTrack = currentItems[0]!.referenceProduct !== undefined ? 'reference' : 'hospital'
          if (existingTrack !== suggestionTrack) {
            bridge.setOptimisticStatus(caseId, sug.id, null)
            continue
          }
        }
        const parsedRoute = medicationRouteSchema.safeParse(sug.routeCode)
        const routeCode = parsedRoute.success ? parsedRoute.data : 'PO'
        const normalizedRefProduct = sug.referenceProduct === undefined
          ? undefined
          : (() => {
              const derived = deriveReferenceMedicationRoutes(sug.referenceProduct)
              const defaultRouteCode = sug.referenceProduct.defaultRouteCode
                ?? sug.referenceProduct.allowedRouteCodes?.[0]
                ?? derived.defaultRouteCode
              const allowedRouteCodes = sug.referenceProduct.allowedRouteCodes
                ?? (derived.allowedRouteCodes.includes(defaultRouteCode)
                  ? derived.allowedRouteCodes
                  : [defaultRouteCode])
              return {
                ...sug.referenceProduct,
                defaultRouteCode,
                allowedRouteCodes,
              }
            })()
        const cleanInstructions = sug.instructions?.trim()
        const clampedCourseDays = Math.max(1, Math.min(30, sug.courseDays))
        const clampedQuantity = Math.max(1, Math.min(1_000, sug.quantity))
        const newLine: PrescriptionDraftLine = {
          key: globalThis.crypto.randomUUID(),
          catalogItemId: sug.catalogItemId,
          doseText: sug.doseText,
          frequencyCode: sug.frequencyCode,
          routeCode,
          courseDays: clampedCourseDays,
          quantity: clampedQuantity,
          ...(cleanInstructions && cleanInstructions.length > 0 ? { instructions: cleanInstructions } : {}),
          ...(normalizedRefProduct !== undefined ? { referenceProduct: normalizedRefProduct } : {}),
        }
        nextRxItems = [...currentItems, newLine]
        rxChanged = true
        rxSnapshots.push({
          id: sug.id,
          snapshot: {
            kind: 'prescription',
            catalogItemId: sug.catalogItemId,
            appliedDoseText: sug.doseText,
            appliedFrequencyCode: sug.frequencyCode,
            appliedRouteCode: routeCode,
            appliedCourseDays: clampedCourseDays,
            appliedQuantity: clampedQuantity,
            previousMode: rxPreviousMode,
          },
        })
      }
    }

    if (nextDoc !== undefined) {
      const committedDoc = nextDoc
      setWorkingClinicalDocuments(current => ({
        ...current,
        [caseId]: committedDoc,
      }))
      saveDocumentDraft({ caseId, document: committedDoc })
      if (lastFlashedField !== undefined) {
        const flashedField = lastFlashedField
        useConsultationAmbientStore.getState().setFlashingField(caseId, flashedField)
        if (typeof window !== 'undefined') {
          window.setTimeout(() => {
            if (useConsultationAmbientStore.getState().flashingFieldByCaseId[caseId] === flashedField) {
              useConsultationAmbientStore.getState().setFlashingField(caseId, null)
            }
          }, 2_400)
        }
      }
    }

    if (diagChanged && nextDiagEntries !== undefined) {
      const committedDiag = nextDiagEntries
      const savedLocal = diagnosisDraft.save(({ discard: _discard, ...prev }) => ({
        ...prev,
        entries: committedDiag,
        dirty: true,
      }))
      if (savedLocal) {
        const committedByCatalogId = new Map(committedDiag.map(entry => [entry.catalogItemId, entry]))
        for (const item of diagSnapshots) {
          const finalEntry = committedByCatalogId.get(item.snapshot.catalogItemId)
          bridge.setUndoSnapshot(caseId, item.id, finalEntry === undefined ? item.snapshot : {
            ...item.snapshot,
            appliedRole: finalEntry.role,
            appliedVerificationStatus: finalEntry.verificationStatus,
            appliedNote: finalEntry.note,
          })
        }
        const serverEntries: DiagnosisDraftEntry[] = committedDiag.map(entry => ({
          catalogItemId: entry.catalogItemId,
          role: entry.role,
          verificationStatus: entry.verificationStatus,
          ...(entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
          ...(entry.referenceConcept !== undefined ? { referenceConcept: entry.referenceConcept } : {}),
        }))
        saveCaseDiagnosis({ caseId, entries: serverEntries })
      }
    }

    if (labChanged) {
      const committedLabs = nextLabRows
      const saved = labDrafts.save(() => committedLabs)
      if (saved) {
        for (const item of labSnapshots) {
          bridge.setUndoSnapshot(caseId, item.id, {
            kind: 'investigation',
            subKind: 'laboratory',
            catalogItemId: item.catalogItemId,
          })
        }
      }
    }

    if (imagingChanged) {
      const committedImaging = nextImagingRows
      const saved = imagingDrafts.save(() => committedImaging)
      if (saved) {
        for (const item of imagingSnapshots) {
          bridge.setUndoSnapshot(caseId, item.id, {
            kind: 'investigation',
            subKind: 'imaging',
            catalogItemId: item.catalogItemId,
          })
        }
      }
    }

    if (pathologyChanged) {
      const committedPathology = nextPathologyRows
      const saved = pathologyDrafts.save(() => committedPathology)
      if (saved) {
        for (const item of pathologySnapshots) {
          bridge.setUndoSnapshot(caseId, item.id, {
            kind: 'investigation',
            subKind: 'pathology',
            catalogItemId: item.catalogItemId,
          })
        }
      }
    }

    if (examChanged) {
      const committedExams = nextExamRows
      const saved = examinationDrafts.save(() => committedExams)
      if (saved) {
        for (const item of examSnapshots) {
          bridge.setUndoSnapshot(caseId, item.id, {
            kind: 'investigation',
            subKind: 'examination',
            catalogItemId: item.catalogItemId,
          })
        }
      }
    }

    if (rxChanged && nextRxItems !== undefined) {
      const committedRx = nextRxItems
      const savedLocal = prescriptionDraft.save(prev => ({
        ...prev,
        mode: 'prescription',
        items: committedRx,
        dirty: true,
      }))
      if (savedLocal) {
        for (const item of rxSnapshots) {
          bridge.setUndoSnapshot(caseId, item.id, item.snapshot)
        }
        const submittedItems = committedRx.map(({ key: _key, instructions, ...item }) => ({
          ...item,
          ...(instructions !== undefined && instructions.trim().length > 0
            ? { instructions: instructions.trim() }
            : {}),
        }))
        const parsedContent = prescriptionDraftContentSchema.safeParse({ items: submittedItems })
        if (parsedContent.success) {
          savePrescription({ caseId, items: parsedContent.data.items })
        }
      }
    }
  }, [
    canWrite,
    caseId,
    catalog,
    currentClinicalDocument,
    detail,
    diagnosisDraft,
    examDraft,
    examinationDrafts,
    imagingDrafts,
    labDrafts,
    pathologyDrafts,
    pendingApplyQueue,
    prescriptionDraft,
    saveCaseDiagnosis,
    saveDocumentDraft,
    savePrescription,
    setWorkingClinicalDocuments,
  ])

  // 4. Consume Undo requests in atomic per-domain batches from right-rail Suggestions pane
  const pendingUndoQueue = useClinicalSuggestionsBridgeStore(s => s.pendingUndoQueue)
  useEffect(() => {
    if (pendingUndoQueue.length === 0 || caseId === undefined || detail === undefined) return
    const batch = pendingUndoQueue.filter(req => req.caseId === caseId)
    if (batch.length === 0) return

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    for (const req of batch) {
      bridge.consumeUndoRequest(req.nonce)
    }
    if (!canWrite) return

    let nextDoc: ClinicalDocumentContent | undefined
    let lastFlashedField: AmbientClinicalDocumentFieldKey | undefined

    let nextDiagEntries: DiagnosisDraftLine[] | undefined
    let diagChanged = false
    let diagHadSnapshot = false

    const removedLabIds = new Set<string>()
    const removedImagingIds = new Set<string>()
    const removedPathologyIds = new Set<string>()
    const removedExamIds = new Set<string>()

    let nextRxItems: PrescriptionDraftLine[] | undefined
    let rxChanged = false
    let rxPrevMode: 'prescription' | 'no-medication' = prescriptionDraft.value.mode

    for (const next of batch) {
      const sug = next.suggestion
      const snapshot = bridge.undoSnapshotsByCaseId[caseId]?.[sug.id]

      if (sug.domain === 'record') {
        const latestSigned = (detail.clinicalDocument?.signed ?? []).reduce<
          NonNullable<DoctorCaseDetail['clinicalDocument']>['signed'][number] | undefined
        >(
          (latest, doc) => (latest === undefined || doc.revisionNumber > latest.revisionNumber ? doc : latest),
          undefined,
        )
        const baseDoc = nextDoc ?? currentClinicalDocument ?? createWorkingClinicalDocument(detail)
        const restoreValue = snapshot?.kind === 'record'
          ? snapshot.previousValue
          : (sug.previousValue ?? latestSigned?.content[sug.field] ?? '')
        nextDoc = {
          ...baseDoc,
          [sug.field]: restoreValue,
        }
        bridge.setUndoSnapshot(caseId, sug.id, null)
        lastFlashedField = sug.field
        continue
      }

      if (sug.domain === 'diagnosis') {
        const currentDiag = nextDiagEntries ?? diagnosisDraft.value.entries
        const prevEntry = snapshot?.kind === 'diagnosis' ? snapshot.previousEntry : undefined
        const demotedId = snapshot?.kind === 'diagnosis' ? snapshot.demotedPrimaryCatalogItemId : undefined
        const replacedPrimary = snapshot?.kind === 'diagnosis' ? snapshot.replacedPrimaryEntry : undefined
        const restoreReplacedPrimary = (lines: DiagnosisDraftLine[]): DiagnosisDraftLine[] => {
          if (replacedPrimary === undefined) return lines
          if (lines.some(entry => entry.catalogItemId === replacedPrimary.catalogItemId)) {
            return lines.map(entry => (
              entry.catalogItemId === replacedPrimary.catalogItemId
                ? { ...entry, role: 'primary' as const }
                : entry
            ))
          }
          return [
            {
              catalogItemId: replacedPrimary.catalogItemId,
              key: globalThis.crypto.randomUUID(),
              role: 'primary' as const,
              verificationStatus: replacedPrimary.verificationStatus as DiagnosisDraftLine['verificationStatus'],
              note: replacedPrimary.note,
              ...(replacedPrimary.snapshotCode !== undefined ? { snapshotCode: replacedPrimary.snapshotCode } : {}),
              ...(replacedPrimary.snapshotDisplay !== undefined ? { snapshotDisplay: replacedPrimary.snapshotDisplay } : {}),
              ...(replacedPrimary.referenceConcept !== undefined ? { referenceConcept: replacedPrimary.referenceConcept } : {}),
            },
            ...lines.map(entry => (entry.role === 'primary' ? { ...entry, role: 'secondary' as const } : entry)),
          ]
        }
        let restored: DiagnosisDraftLine[]
        if (prevEntry !== undefined) {
          restored = restoreReplacedPrimary(currentDiag.map((entry) => {
            if (entry.catalogItemId === sug.catalogItemId) {
              return {
                ...entry,
                role: prevEntry.role,
                verificationStatus: prevEntry.verificationStatus as DiagnosisDraftLine['verificationStatus'],
                note: prevEntry.note,
              }
            }
            if (demotedId !== undefined && entry.catalogItemId === demotedId) {
              return { ...entry, role: 'primary' as const }
            }
            return entry
          }))
        } else {
          const remaining = currentDiag.filter(
            entry => entry.catalogItemId !== sug.catalogItemId,
          )
          restored = restoreReplacedPrimary(remaining.map(entry => (
            demotedId !== undefined && entry.catalogItemId === demotedId
              ? { ...entry, role: 'primary' as const }
              : entry
          )))
          if (restored.length > 0 && !restored.some(entry => entry.role === 'primary')) {
            const firstEligible = restored.findIndex(entry => entry.verificationStatus !== 'refuted')
            if (firstEligible >= 0) {
              restored = restored.map((entry, idx) => (
                idx === firstEligible ? { ...entry, role: 'primary' as const } : entry
              ))
            }
          }
        }
        nextDiagEntries = sortDiagnosesPrimaryFirst(restored)
        diagChanged = true
        if (snapshot !== undefined) diagHadSnapshot = true
        bridge.setUndoSnapshot(caseId, sug.id, null)
        continue
      }

      if (sug.domain === 'investigation') {
        if (sug.subKind === 'laboratory') {
          removedLabIds.add(sug.catalogItemId)
        } else if (sug.subKind === 'imaging') {
          removedImagingIds.add(sug.catalogItemId)
        } else if (sug.subKind === 'pathology') {
          removedPathologyIds.add(sug.catalogItemId)
        } else {
          removedExamIds.add(sug.catalogItemId)
        }
        bridge.setUndoSnapshot(caseId, sug.id, null)
        continue
      }

      if (sug.domain === 'prescription') {
        const currentRx = nextRxItems ?? prescriptionDraft.value.items
        const remaining = currentRx.filter(
          item => item.catalogItemId !== sug.catalogItemId,
        )
        if (snapshot?.kind === 'prescription' && remaining.length === 0 && snapshot.previousMode === 'no-medication') {
          rxPrevMode = 'no-medication'
        }
        nextRxItems = remaining
        rxChanged = true
        bridge.setUndoSnapshot(caseId, sug.id, null)
      }
    }

    if (nextDoc !== undefined) {
      const committedDoc = nextDoc
      setWorkingClinicalDocuments(current => ({
        ...current,
        [caseId]: committedDoc,
      }))
      saveDocumentDraft({ caseId, document: committedDoc })
      if (lastFlashedField !== undefined) {
        const flashedField = lastFlashedField
        useConsultationAmbientStore.getState().setFlashingField(caseId, flashedField)
        if (typeof window !== 'undefined') {
          window.setTimeout(() => {
            if (useConsultationAmbientStore.getState().flashingFieldByCaseId[caseId] === flashedField) {
              useConsultationAmbientStore.getState().setFlashingField(caseId, null)
            }
          }, 2_400)
        }
      }
    }

    if (diagChanged && nextDiagEntries !== undefined) {
      const sorted = nextDiagEntries
      diagnosisDraft.save(({ discard: _discard, ...prev }) => ({
        ...prev,
        entries: sorted,
        dirty: sorted.length > 0,
      }))
      if (sorted.length > 0 || diagHadSnapshot || detail.diagnosis?.draft !== undefined) {
        saveCaseDiagnosis({
          caseId,
          entries: sorted.map(entry => ({
            catalogItemId: entry.catalogItemId,
            role: entry.role,
            verificationStatus: entry.verificationStatus,
            ...(entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
            ...(entry.referenceConcept !== undefined ? { referenceConcept: entry.referenceConcept } : {}),
          })),
        })
      }
    }

    if (removedLabIds.size > 0) {
      labDrafts.save(prev => prev.filter(
        row => !(row.value.kind === 'laboratory' && removedLabIds.has(row.value.catalogItemId)),
      ))
    }
    if (removedImagingIds.size > 0) {
      imagingDrafts.save(prev => prev.filter(
        row => !(row.value.kind === 'imaging' && removedImagingIds.has(row.value.serviceId)),
      ))
    }
    if (removedPathologyIds.size > 0) {
      pathologyDrafts.save(prev => prev.filter(
        row => !(row.value.kind === 'pathology' && removedPathologyIds.has(row.value.serviceId)),
      ))
    }
    if (removedExamIds.size > 0) {
      examinationDrafts.save(prev => prev.filter(row => !removedExamIds.has(row.value.serviceId)))
      if (examDraft.value !== null && removedExamIds.has(examDraft.value.serviceId)) {
        examDraft.save(() => null)
      }
    }

    if (rxChanged && nextRxItems !== undefined) {
      const activeRx = detail.medicationConclusion?.prescription
      const hasActivePrescription = activeRx !== undefined && activeRx.status !== 'withdrawn'
      const hasNoMedication = detail.medicationConclusion?.noMedication !== undefined
      const remaining = nextRxItems
      const finalMode = remaining.length === 0 && rxPrevMode === 'no-medication'
        ? 'no-medication'
        : prescriptionDraft.value.mode
      prescriptionDraft.save(prev => ({
        ...prev,
        mode: finalMode,
        items: remaining,
        dirty: !hasActivePrescription && !hasNoMedication && remaining.length > 0,
      }))
      if (!hasActivePrescription && !hasNoMedication) {
        if (remaining.length > 0) {
          const submittedItems = remaining.map(({ key: _key, instructions, ...item }) => ({
            ...item,
            ...(instructions !== undefined && instructions.trim().length > 0
              ? { instructions: instructions.trim() }
              : {}),
          }))
          const parsedContent = prescriptionDraftContentSchema.safeParse({ items: submittedItems })
          if (parsedContent.success) {
            savePrescription({ caseId, items: parsedContent.data.items })
          }
        } else if (detail.medicationConclusion?.draft !== undefined) {
          removePrescriptionDraft({ caseId })
        }
      }
    }
  }, [
    canWrite,
    caseId,
    currentClinicalDocument,
    detail,
    diagnosisDraft,
    examDraft,
    examinationDrafts,
    imagingDrafts,
    labDrafts,
    pathologyDrafts,
    pendingUndoQueue,
    prescriptionDraft,
    removePrescriptionDraft,
    saveCaseDiagnosis,
    saveDocumentDraft,
    savePrescription,
    setWorkingClinicalDocuments,
  ])
}
