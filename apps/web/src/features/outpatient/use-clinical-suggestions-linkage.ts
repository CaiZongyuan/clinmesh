import type { DoctorCaseSection } from '@clinmesh/contracts/agent'
import {
  ambientClinicalDocumentFieldKeySchema,
  type AmbientClinicalDocumentFieldKey,
} from '@clinmesh/contracts/agent-sessions'
import {
  prescriptionDraftContentSchema,
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type DiagnosisDraftEntry,
  type DoctorCaseDetail,
  type PrescriptionDraftItem,
} from '@clinmesh/contracts/his'
import type { ReviewedInvestigationService } from '@clinmesh/contracts/investigation-billing'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { deriveReferenceMedicationRoutes } from '@clinmesh/core/medication-safety'
import { useEffect, useMemo } from 'react'
import { reviewedInvestigationService } from '../billing-drg/index.ts'
import {
  useClinicalSuggestionsBridgeStore,
  type CenterDiagnosisDraftEntrySummary,
  type CenterPrescriptionDraftItemSummary,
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

  // 3. Consume Apply (Accept) requests from right-rail Suggestions pane
  const pendingApplyQueue = useClinicalSuggestionsBridgeStore(s => s.pendingApplyQueue)
  useEffect(() => {
    if (pendingApplyQueue.length === 0 || caseId === undefined || detail === undefined) return
    const next = pendingApplyQueue.find(req => req.caseId === caseId)
    if (next === undefined) return

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.consumeApplyRequest(next.nonce)
    if (!canWrite) return

    const sug = next.suggestion

    // Domain 1: Structured 12-field EMR Record (supports both pre-sign draft AND post-sign revision draft!)
    if (sug.domain === 'record') {
      const baseDoc = currentClinicalDocument ?? createWorkingClinicalDocument(detail)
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
      const nextDoc: ClinicalDocumentContent = {
        ...baseDoc,
        [sug.field]: appliedValue,
      }
      bridge.setUndoSnapshot(caseId, sug.id, {
        kind: 'record',
        field: sug.field,
        previousValue,
        appliedValue,
      })
      setWorkingClinicalDocuments(current => ({
        ...current,
        [caseId]: nextDoc,
      }))
      saveDocumentDraft({ caseId, document: nextDoc })
      useConsultationAmbientStore.getState().setFlashingField(caseId, sug.field)
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          if (useConsultationAmbientStore.getState().flashingFieldByCaseId[caseId] === sug.field) {
            useConsultationAmbientStore.getState().setFlashingField(caseId, null)
          }
        }, 2_400)
      }
      return
    }

    // Domain 2: Clinical Diagnosis Draft (supports both adding new diagnoses & upgrading existing provisional -> confirmed!)
    if (sug.domain === 'diagnosis') {
      const seededFromConfirmation: DiagnosisDraftLine[] =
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

      const existingEntry = seededFromConfirmation.find(entry => entry.catalogItemId === sug.catalogItemId)
      const catalogEntry = catalog?.diagnoses.find(item => item.id === sug.catalogItemId)
      const existingPrimary = seededFromConfirmation.find(entry => entry.role === 'primary')

      if (existingEntry !== undefined) {
        const effectiveRole: 'primary' | 'secondary' =
          sug.role === 'primary' ? 'primary' : existingEntry.role
        const effectiveStatus = effectiveRole === 'primary' && sug.verificationStatus === 'refuted'
          ? 'provisional'
          : sug.verificationStatus
        const effectiveNote = sug.note !== undefined && sug.note.trim().length > 0
          ? sug.note.trim()
          : existingEntry.note
        const demotedPrimaryCatalogItemId =
          effectiveRole === 'primary'
          && existingPrimary !== undefined
          && existingPrimary.catalogItemId !== existingEntry.catalogItemId
            ? existingPrimary.catalogItemId
            : undefined

        const nextEntries = sortDiagnosesPrimaryFirst(
          seededFromConfirmation.map((entry) => {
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

        const savedLocal = diagnosisDraft.save(({ discard: _discard, ...prev }) => ({
          ...prev,
          entries: nextEntries,
          dirty: true,
        }))
        if (savedLocal) {
          bridge.setUndoSnapshot(caseId, sug.id, {
            kind: 'diagnosis',
            catalogItemId: sug.catalogItemId,
            ...(demotedPrimaryCatalogItemId !== undefined ? { demotedPrimaryCatalogItemId } : {}),
            previousEntry: {
              role: existingEntry.role,
              verificationStatus: existingEntry.verificationStatus,
              note: existingEntry.note,
            },
            appliedRole: effectiveRole,
            appliedVerificationStatus: effectiveStatus,
            appliedNote: effectiveNote,
          })
          const serverEntries: DiagnosisDraftEntry[] = nextEntries.map(entry => ({
            catalogItemId: entry.catalogItemId,
            role: entry.role,
            verificationStatus: entry.verificationStatus,
            ...(entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
            ...(entry.referenceConcept !== undefined ? { referenceConcept: entry.referenceConcept } : {}),
          }))
          saveCaseDiagnosis({ caseId, entries: serverEntries })
        }
        return
      }

      if (seededFromConfirmation.length >= 8) return
      const demotedPrimaryCatalogItemId = sug.role === 'primary' && existingPrimary !== undefined
        ? existingPrimary.catalogItemId
        : undefined
      const effectiveRole: 'primary' | 'secondary' =
        sug.role === 'primary' || seededFromConfirmation.length === 0 ? 'primary' : 'secondary'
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
      const nextEntries = sortDiagnosesPrimaryFirst([
        ...seededFromConfirmation.map(entry => (
          effectiveRole === 'primary' && entry.role === 'primary'
            ? { ...entry, role: 'secondary' as const }
            : entry
        )),
        newLine,
      ])
      const savedLocal = diagnosisDraft.save(({ discard: _discard, ...prev }) => ({
        ...prev,
        entries: nextEntries,
        dirty: true,
      }))
      if (savedLocal) {
        bridge.setUndoSnapshot(caseId, sug.id, {
          kind: 'diagnosis',
          catalogItemId: sug.catalogItemId,
          ...(demotedPrimaryCatalogItemId !== undefined ? { demotedPrimaryCatalogItemId } : {}),
          appliedRole: effectiveRole,
          appliedVerificationStatus: effectiveStatus,
          appliedNote: sug.note ?? '',
        })
        const serverEntries: DiagnosisDraftEntry[] = nextEntries.map(entry => ({
          catalogItemId: entry.catalogItemId,
          role: entry.role,
          verificationStatus: entry.verificationStatus,
          ...(entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
          ...(entry.referenceConcept !== undefined ? { referenceConcept: entry.referenceConcept } : {}),
        }))
        saveCaseDiagnosis({ caseId, entries: serverEntries })
      }
      return
    }

    // Domain 3: Investigations (Lab / Imaging / Pathology / Examination)
    if (sug.domain === 'investigation') {
      if (sug.subKind === 'laboratory') {
        if (labDrafts.rows.some(r => r.value.kind === 'laboratory' && r.value.catalogItemId === sug.catalogItemId)) {
          return
        }
        if (labDrafts.rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) return
        const catalogLab = catalog?.laboratory.find(item => item.id === sug.catalogItemId)
        const resolvedReviewed: ReviewedInvestigationService | undefined =
          sug.reviewedService?.outpatientBilling != null
            ? sug.reviewedService
            : (reviewedInvestigationService(catalogLab) ?? sug.reviewedService)
        const saved = labDrafts.save(prev => [
          ...prev,
          {
            label: catalogLab?.nameZh ?? sug.display,
            value: {
              source: 'manual',
              kind: 'laboratory',
              catalogItemId: sug.catalogItemId,
              indicationCode: sug.indicationCode ?? 'clinical-evaluation',
              ...(resolvedReviewed !== undefined ? { reviewedService: resolvedReviewed } : {}),
            },
          },
        ])
        if (saved) {
          bridge.setUndoSnapshot(caseId, sug.id, {
            kind: 'investigation',
            subKind: 'laboratory',
            catalogItemId: sug.catalogItemId,
          })
        }
        return
      }
      if (sug.subKind === 'imaging') {
        if (imagingDrafts.rows.some(r => r.value.kind === 'imaging' && r.value.serviceId === sug.catalogItemId)) {
          return
        }
        if (imagingDrafts.rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) return
        const saved = imagingDrafts.save(prev => [
          ...prev,
          {
            label: sug.display,
            value: {
              source: 'manual',
              kind: 'imaging',
              serviceId: sug.catalogItemId,
              indication: sug.indication ?? sug.rationale ?? sug.display,
              ...(sug.reviewedService !== undefined ? { reviewedService: sug.reviewedService } : {}),
            },
          },
        ])
        if (saved) {
          bridge.setUndoSnapshot(caseId, sug.id, {
            kind: 'investigation',
            subKind: 'imaging',
            catalogItemId: sug.catalogItemId,
          })
        }
        return
      }
      if (sug.subKind === 'pathology') {
        if (pathologyDrafts.rows.some(r => r.value.kind === 'pathology' && r.value.serviceId === sug.catalogItemId)) {
          return
        }
        if (pathologyDrafts.rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) return
        const saved = pathologyDrafts.save(prev => [
          ...prev,
          {
            label: sug.display,
            value: {
              source: 'manual',
              kind: 'pathology',
              serviceId: sug.catalogItemId,
              sourceProcedureReference: sug.sourceProcedureReference ?? '门诊取材标本',
              purpose: sug.purpose ?? sug.indication ?? sug.display,
              ...(sug.reviewedService !== undefined ? { reviewedService: sug.reviewedService } : {}),
            },
          },
        ])
        if (saved) {
          bridge.setUndoSnapshot(caseId, sug.id, {
            kind: 'investigation',
            subKind: 'pathology',
            catalogItemId: sug.catalogItemId,
          })
        }
        return
      }
      // Functional Examination (multi-item persistent pending list, aligned with Lab / Imaging / Pathology!)
      if (examinationDrafts.rows.some(row => row.value.serviceId === sug.catalogItemId)) {
        return
      }
      if (examinationDrafts.rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) return
      const saved = examinationDrafts.save(prev => [
        ...prev,
        {
          label: sug.display,
          value: {
            serviceId: sug.catalogItemId,
            indication: sug.indication ?? sug.rationale ?? sug.display,
            ...(sug.reviewedService !== undefined ? { reviewedService: sug.reviewedService } : {}),
          },
        },
      ])
      if (saved) {
        bridge.setUndoSnapshot(caseId, sug.id, {
          kind: 'investigation',
          subKind: 'examination',
          catalogItemId: sug.catalogItemId,
        })
      }
      return
    }

    // Domain 4: Prescription Draft
    if (sug.domain === 'prescription') {
      const activeRx = detail.medicationConclusion?.prescription
      const hasActivePrescription = activeRx !== undefined && activeRx.status !== 'withdrawn'
      if (hasActivePrescription || detail.medicationConclusion?.noMedication !== undefined) {
        bridge.setOptimisticStatus(caseId, sug.id, null)
        return
      }
      const currentItems = prescriptionDraft.value.items
      if (currentItems.some(item => item.catalogItemId === sug.catalogItemId)) return
      if (currentItems.length >= 8) return
      // Refuse stale/broken suggestions that reference an unknown catalog ID without a hydrated referenceProduct
      const existsInHospitalCatalog = catalog === undefined
        || catalog.medications.some(item => item.id === sug.catalogItemId)
      if (sug.referenceProduct === undefined && !existsInHospitalCatalog) {
        bridge.setOptimisticStatus(caseId, sug.id, null)
        return
      }
      const parsedRoute = medicationRouteSchema.safeParse(sug.routeCode)
      const routeCode = parsedRoute.success ? parsedRoute.data : 'PO'
      const previousMode = prescriptionDraft.value.mode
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
      const nextItems = [...currentItems, newLine]
      const savedLocal = prescriptionDraft.save(prev => ({
        ...prev,
        mode: 'prescription',
        items: nextItems,
        dirty: true,
      }))
      if (savedLocal) {
        bridge.setUndoSnapshot(caseId, sug.id, {
          kind: 'prescription',
          catalogItemId: sug.catalogItemId,
          appliedDoseText: sug.doseText,
          appliedFrequencyCode: sug.frequencyCode,
          appliedRouteCode: routeCode,
          appliedCourseDays: clampedCourseDays,
          appliedQuantity: clampedQuantity,
          previousMode,
        })
        const submittedItems = nextItems.map(({ key: _key, instructions, ...item }) => ({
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

  // 4. Consume Undo requests from right-rail Suggestions pane
  const pendingUndoQueue = useClinicalSuggestionsBridgeStore(s => s.pendingUndoQueue)
  useEffect(() => {
    if (pendingUndoQueue.length === 0 || caseId === undefined || detail === undefined) return
    const next = pendingUndoQueue.find(req => req.caseId === caseId)
    if (next === undefined) return

    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.consumeUndoRequest(next.nonce)
    if (!canWrite) return

    const sug = next.suggestion
    const snapshot = bridge.undoSnapshotsByCaseId[caseId]?.[sug.id]

    if (sug.domain === 'record') {
      const latestSigned = (detail.clinicalDocument?.signed ?? []).reduce<
        NonNullable<DoctorCaseDetail['clinicalDocument']>['signed'][number] | undefined
      >(
        (latest, doc) => (latest === undefined || doc.revisionNumber > latest.revisionNumber ? doc : latest),
        undefined,
      )
      const baseDoc = currentClinicalDocument ?? createWorkingClinicalDocument(detail)
      const restoreValue = snapshot?.kind === 'record'
        ? snapshot.previousValue
        : (sug.previousValue ?? latestSigned?.content[sug.field] ?? '')
      const nextDoc: ClinicalDocumentContent = {
        ...baseDoc,
        [sug.field]: restoreValue,
      }
      bridge.setUndoSnapshot(caseId, sug.id, null)
      setWorkingClinicalDocuments(current => ({
        ...current,
        [caseId]: nextDoc,
      }))
      saveDocumentDraft({ caseId, document: nextDoc })
      useConsultationAmbientStore.getState().setFlashingField(caseId, sug.field)
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          if (useConsultationAmbientStore.getState().flashingFieldByCaseId[caseId] === sug.field) {
            useConsultationAmbientStore.getState().setFlashingField(caseId, null)
          }
        }, 2_400)
      }
      return
    }

    if (sug.domain === 'diagnosis') {
      const prevEntry = snapshot?.kind === 'diagnosis' ? snapshot.previousEntry : undefined
      const demotedId = snapshot?.kind === 'diagnosis' ? snapshot.demotedPrimaryCatalogItemId : undefined
      let restored: DiagnosisDraftLine[]
      if (prevEntry !== undefined) {
        restored = diagnosisDraft.value.entries.map((entry) => {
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
        })
      } else {
        const remaining = diagnosisDraft.value.entries.filter(
          entry => entry.catalogItemId !== sug.catalogItemId,
        )
        restored = remaining.map(entry => (
          demotedId !== undefined && entry.catalogItemId === demotedId
            ? { ...entry, role: 'primary' as const }
            : entry
        ))
        if (restored.length > 0 && !restored.some(entry => entry.role === 'primary')) {
          const firstEligible = restored.findIndex(entry => entry.verificationStatus !== 'refuted')
          if (firstEligible >= 0) {
            restored = restored.map((entry, idx) => (
              idx === firstEligible ? { ...entry, role: 'primary' as const } : entry
            ))
          }
        }
      }
      const sorted = sortDiagnosesPrimaryFirst(restored)
      diagnosisDraft.save(({ discard: _discard, ...prev }) => ({
        ...prev,
        entries: sorted,
        dirty: sorted.length > 0,
      }))
      bridge.setUndoSnapshot(caseId, sug.id, null)
      if (sorted.length > 0 || snapshot !== undefined || detail.diagnosis?.draft !== undefined) {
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
      return
    }

    if (sug.domain === 'investigation') {
      if (sug.subKind === 'laboratory') {
        labDrafts.save(prev => prev.filter(
          row => !(row.value.kind === 'laboratory' && row.value.catalogItemId === sug.catalogItemId),
        ))
      } else if (sug.subKind === 'imaging') {
        imagingDrafts.save(prev => prev.filter(
          row => !(row.value.kind === 'imaging' && row.value.serviceId === sug.catalogItemId),
        ))
      } else if (sug.subKind === 'pathology') {
        pathologyDrafts.save(prev => prev.filter(
          row => !(row.value.kind === 'pathology' && row.value.serviceId === sug.catalogItemId),
        ))
      } else {
        examinationDrafts.save(prev => prev.filter(row => row.value.serviceId !== sug.catalogItemId))
        if (examDraft.value?.serviceId === sug.catalogItemId) {
          examDraft.save(() => null)
        }
      }
      bridge.setUndoSnapshot(caseId, sug.id, null)
      return
    }

    if (sug.domain === 'prescription') {
      const activeRx = detail.medicationConclusion?.prescription
      const hasActivePrescription = activeRx !== undefined && activeRx.status !== 'withdrawn'
      const hasNoMedication = detail.medicationConclusion?.noMedication !== undefined
      const remaining = prescriptionDraft.value.items.filter(
        item => item.catalogItemId !== sug.catalogItemId,
      )
      const prevMode = snapshot?.kind === 'prescription' && remaining.length === 0 && snapshot.previousMode === 'no-medication'
        ? 'no-medication'
        : prescriptionDraft.value.mode
      prescriptionDraft.save(prev => ({
        ...prev,
        mode: prevMode,
        items: remaining,
        dirty: !hasActivePrescription && !hasNoMedication && remaining.length > 0,
      }))
      bridge.setUndoSnapshot(caseId, sug.id, null)
      if (hasActivePrescription || hasNoMedication) {
        return
      }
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
