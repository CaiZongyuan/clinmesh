import type { FhirResource } from '@clinmesh/contracts/fhir'
import {
  clinicalDocumentContentSchema,
  clinicalDocumentDraftContentSchema,
  clinicalDocumentOriginSnapshotSchema,
  type ApiConflict,
  type EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import type { ActorContext } from '../../../kernel/index.ts'
import {
  documentDraftContentSchema,
  encounterCompletionResourceSchema,
  evaluateEncounterCompletionGate,
  primaryDiagnosisState,
  firstVisitDraftContentSchema,
  hasPendingClinicalDocumentRevisionDraft,
  hasReturnOrigin,
  legacyClinicalDocumentFromComposition,
  provenanceReasonSchema,
  revisitDraftContentSchema,
  hasDiagnosisDraftEntries,
  structuredClinicalDocumentFromComposition,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientChangesetSignBaseline } from '../ports.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

/** 门诊病历的只读投影，以及签署、修订和完诊前的状态查询。 */
export class OutpatientClinicalDocumentQueries {
  readonly #context: OutpatientWorkflowContext

  constructor(context: OutpatientWorkflowContext) {
    this.#context = context
  }

  hasSignedRoot(context: ActorContext, caseId: string): boolean {
    return this.#context.documents.findSignedDocumentRoot(context, caseId) !== undefined
  }

  clinicalDocumentState(
    context: ActorContext,
    caseId: string,
    investigations: ReturnType<OutpatientWorkflowContext['visitInvestigations']> | undefined,
  ) {
    const clinicalDocumentDraft = this.#context.documents.findStructuredDocumentDraft(context, caseId)
    const signed = this.structuredClinicalDocuments(context, caseId)
    const latest = signed.at(-1)
    return {
      clinicalDocument: clinicalDocumentDraft === undefined && signed.length === 0
        ? undefined
        : {
            ...(clinicalDocumentDraft === undefined ? {} : {
              draft: {
                ...clinicalDocumentDraftContentSchema.parse(JSON.parse(clinicalDocumentDraft.content_json)),
                updatedAt: clinicalDocumentDraft.updated_at,
                version: clinicalDocumentDraft.version,
              },
            }),
            ...(latest && investigations && this.#context.requiresReportUpdate(context, latest.compositionId, investigations)
              ? { requiresReportUpdate: true } : {}),
            signed,
          },
      signedCount: signed.length,
    }
  }

  clinicalDraftSummary(context: ActorContext, caseId: string) {
    const draftRows = this.#context.documents.listLegacyClinicalDrafts(context, caseId)
    const drafts: Record<string, unknown> = {}
    for (const draft of draftRows) {
      if (draft.draft_kind === 'first-visit') {
        drafts.firstVisit = {
          ...firstVisitDraftContentSchema.parse(JSON.parse(draft.content_json)),
          version: draft.version,
        }
      } else if (draft.draft_kind === 'revisit') {
        const value = revisitDraftContentSchema.parse(JSON.parse(draft.content_json))
        drafts.revisit = {
          ...value,
          conditionVersion: this.#context.fhir.read(context, 'Condition', value.conditionId).meta?.versionId,
          version: draft.version,
        }
      } else {
        drafts.document = {
          ...documentDraftContentSchema.parse(JSON.parse(draft.content_json)),
          version: draft.version,
        }
      }
    }
    const prescriptionSummary = this.#context.hasPharmacy
      ? this.#context.pharmacy.readLegacyDraftPrescriptionSummary(context, caseId)
      : undefined
    if (prescriptionSummary !== undefined) {
      drafts.prescription = prescriptionSummary
    }
    return Object.keys(drafts).length === 0 ? undefined : drafts
  }

  encounterCompletionPolicy(context: ActorContext, encounterId: string, signing = true): EncounterCompletionPreview {
    const outpatientCase = this.#context.caseByEncounter(context, encounterId)
    const access = this.#context.assertCaseReadable(context, outpatientCase.case_id, outpatientCase.patient_id)
    if (access.source === 'unit-pool') {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The outpatient case has not been claimed by an attending doctor')
    }
    if (!this.#context.hasConsultation(context, outpatientCase.case_id)) {
      throw new WorkflowError(
        'WORKFLOW_CONFLICT',
        'Encounter completion is available only for an independent Consultation',
      )
    }
    const encounter = encounterCompletionResourceSchema.parse(
      this.#context.fhir.read(context, 'Encounter', encounterId),
    )
    const diagnosis = this.#context.confirmedDiagnoses(context, outpatientCase.case_id)
    const primary = primaryDiagnosisState(diagnosis?.entries)
    const documents = this.structuredClinicalDocuments(context, outpatientCase.case_id)
    const signedDocument = documents.at(-1)
    const reportClosure = this.#context.reportClosure.evaluate(context, outpatientCase.case_id, signing)
    const reports = this.#context.hasDiagnostics ? this.#context.diagnostics.visitReports(context, outpatientCase.case_id) : []
    const medicationConclusion = this.#context.medicationConclusion.evaluate(
      context,
      outpatientCase.case_id,
    )
    const medicationConclusionRecorded = !medicationConclusion.enforced || medicationConclusion.recorded
    const hasConfirmedNoMedicationOnly = medicationConclusion.hasNoMedicationConclusion === true
      && medicationConclusion.hasActivePrescription !== true
    const clinicalDocumentDraft = this.#context.documents.findStructuredDocumentDraft(
      context,
      outpatientCase.case_id,
    )
    const hasPendingDocumentDraft = clinicalDocumentDraft !== undefined && (
      signedDocument === undefined
      || hasPendingClinicalDocumentRevisionDraft(
        signedDocument.content,
        clinicalDocumentDraftContentSchema.parse(JSON.parse(clinicalDocumentDraft.content_json)),
      )
    )
    const diagnosisState = this.#context.diagnoses.findDiagnosisState(context, outpatientCase.case_id)
    const hasPendingDiagnosisDraft = hasDiagnosisDraftEntries(diagnosisState?.draft_json)

    let strictBlockEvaluated: boolean | undefined
    const hasNonMedicationStrictBlock = (): boolean => {
      if (strictBlockEvaluated !== undefined) return strictBlockEvaluated
      if (this.#context.requiresSameVisitReview(context, outpatientCase.case_id)) {
        strictBlockEvaluated = true
        return true
      }
      if (!reportClosure.allClosed) {
        strictBlockEvaluated = true
        return true
      }
      if (
        this.#context.hasDiagnostics
        && this.#context.diagnostics.hasAbnormalOrUnclosedResults?.(context, outpatientCase.case_id, {
          allowPendingSameVisitReview: signing,
        }) === true
      ) {
        strictBlockEvaluated = true
        return true
      }
      if (this.#context.hasCds) {
        const quality = this.#context.cds.evaluateOutpatientCompletionQuality(context, {
          caseId: outpatientCase.case_id,
          encounterId,
        })
        if (quality.redLines.length > 0 || quality.alerts.length > 0) {
          strictBlockEvaluated = true
          return true
        }
        if (this.#context.cds.hasUndismissedHighRiskBlockingPrompts?.(context, outpatientCase.case_id) === true) {
          strictBlockEvaluated = true
          return true
        }
      }
      strictBlockEvaluated = false
      return false
    }

    const extraItems = this.#context.encounterCompletionExtension?.evaluateCompletionConditions(
      context,
      outpatientCase.case_id,
    ) ?? []
    const unresolvedReturn = this.#context.hasUnresolvedReturnedPrescription(
      context,
      outpatientCase.case_id,
      extraItems,
    )

    const allowPreliminaryPrimaryDiagnosis = primary === 'preliminary'
      && hasConfirmedNoMedicationOnly
      && !unresolvedReturn
      && !hasNonMedicationStrictBlock()
    const basePolicy = evaluateEncounterCompletionGate({
      encounterId,
      encounterStatus: encounter.status,
      encounterVersion: encounter.meta.versionId,
      primaryDiagnosisConfirmed: primary === 'confirmed',
      primaryDiagnosisPreliminary: primary === 'preliminary',
      allowPreliminaryPrimaryDiagnosis,
      signedDocumentContent: signedDocument?.content,
      requiredReportsAcknowledged: reportClosure.allClosed,
      handoffCount: reportClosure.handoffCount,
      firstUnacknowledgedReportKind: reportClosure.firstUnclosedKind,
      medicationConclusionRecorded,
      hasPendingDocumentDraft,
      pendingInvestigationDraftTarget: reportClosure.pendingDraftTarget,
      hasPendingDiagnosisDraft,
      hasPendingMedicationDraft: medicationConclusion.hasPendingDraft,
    })
    if (reports.length) basePolicy.reports = reports
    const allItems = [...basePolicy.items]
    if (
      unresolvedReturn
      && !extraItems.some(item => item.code === 'medication-conclusion-recorded' && item.status === 'incomplete')
    ) {
      const existing = allItems.findIndex(candidate => candidate.code === 'medication-conclusion-recorded')
      const returnBlocker = {
        code: 'medication-conclusion-recorded' as const,
        status: 'incomplete' as const,
        statusText: '存在尚未处理的药师退回处方，请先重开或处理',
        target: 'medication-conclusion' as const,
      }
      if (existing < 0) allItems.push(returnBlocker)
      else allItems[existing] = returnBlocker
    }
    for (const item of extraItems) {
      const existing = allItems.findIndex(candidate => candidate.code === item.code)
      if (existing < 0) allItems.push(item)
      else if (item.status === 'incomplete') allItems[existing] = item
    }
    const hasExtraMedicationIncomplete = extraItems.some(
      item => item.code === 'medication-conclusion-recorded' && item.status === 'incomplete',
    )
    const canConfirmNoMedication = signing
      && encounter.status === 'in-progress'
      && this.#context.hasPharmacy
      && medicationConclusion.enforced
      && !medicationConclusion.recorded
      && !medicationConclusion.hasPendingDraft
      && medicationConclusion.hasActivePrescription !== true
      && !unresolvedReturn
      && !hasExtraMedicationIncomplete
      && signedDocument !== undefined
      && primary !== 'missing'
      && reportClosure.allClosed
      && !hasPendingDocumentDraft
      && !hasPendingDiagnosisDraft
      && reportClosure.pendingDraftTarget === undefined
      && allItems.every(item => (
        item.status === 'complete'
        || item.code === 'medication-conclusion-recorded'
        || (item.code === 'primary-diagnosis-confirmed' && primary === 'preliminary')
      ))
      && !hasNonMedicationStrictBlock()
    if (extraItems.length === 0 && !unresolvedReturn) {
      return canConfirmNoMedication ? { ...basePolicy, canConfirmNoMedication: true } : basePolicy
    }
    return {
      ...basePolicy,
      ...(canConfirmNoMedication ? { canConfirmNoMedication: true } : {}),
      canComplete: encounter.status === 'in-progress'
        && allItems.every(item => item.status === 'complete'),
      items: allItems,
    }
  }

  readOutpatientSignBaseline(
    context: ActorContext,
    caseId: string,
  ): OutpatientChangesetSignBaseline {
    const outpatientCase = this.#context.cases.findCaseById(context, caseId)
    if (outpatientCase === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    }
    const encounter = encounterCompletionResourceSchema.parse(
      this.#context.fhir.read(context, 'Encounter', outpatientCase.encounter_id),
    )
    const signedDocuments = this.structuredClinicalDocuments(context, outpatientCase.case_id)
    const latestSigned = signedDocuments.at(-1)
    const confirmedDiagnosis = this.#context.confirmedDiagnoses(context, outpatientCase.case_id)
    const primaryState = primaryDiagnosisState(confirmedDiagnosis?.entries)
    return {
      caseId: outpatientCase.case_id,
      encounterId: outpatientCase.encounter_id,
      patientId: outpatientCase.patient_id,
      encounterVersion: encounter.meta.versionId,
      hasSignedClinicalNote: latestSigned !== undefined,
      ...(latestSigned === undefined
        ? {}
        : {
            latestSignedContent: latestSigned.content,
            latestSignedCompositionId: latestSigned.compositionId,
            latestSignedCompositionVersion: latestSigned.compositionVersion,
          }),
      hasConfirmedPrimaryDiagnosis: primaryState !== 'missing',
      hasDefinitivePrimaryDiagnosis: primaryState === 'confirmed',
      requiresSameVisitReview: this.#context.requiresSameVisitReview(context, outpatientCase.case_id),
    }
  }

  clinicalExpectedReferences(
    context: ActorContext,
    caseId: string,
    encounterId: string,
    taskId: string | null,
  ): string[] {
    const revisit = this.#context.documents.findLegacyClinicalDraft(context, caseId, 'revisit')
    const conditionId = revisit === undefined
      ? undefined
      : revisitDraftContentSchema.parse(JSON.parse(revisit.content_json)).conditionId
    const medicationRequestIds = this.#context.hasPharmacy
      ? this.#context.pharmacy.listCasePrescriptionMedicationRequestIds(context, caseId)
      : []
    return [
      `Encounter/${encounterId}`,
      ...(taskId === null ? [] : [`Task/${taskId}`]),
      ...(typeof conditionId === 'string' ? [`Condition/${conditionId}`] : []),
      ...medicationRequestIds.map(id => `MedicationRequest/${id}`),
    ]
  }

  structuredClinicalDocuments(context: ActorContext, caseId: string) {
    return this.clinicalDocuments(context, caseId, structuredClinicalDocumentFromComposition)
  }

  hasReturnVisit(context: ActorContext, patientId: string, encounterId: string) {
    const ids = this.#context.cases.listPatientOutpatientEncounters(context, patientId)
      .map(row => row.encounter_id).filter(id => id !== encounterId)
    for (const visit of this.#context.fhir.readBatch(context, 'Encounter', ids).values()) {
      if (hasReturnOrigin(visit.extension, encounterId)) return true
    }
    return false
  }

  completedCaseClinicalDocuments(context: ActorContext, caseId: string) {
    const visit = this.#context.cases.findCaseById(context, caseId)
    const locked = visit && this.hasReturnVisit(context, visit.patient_id, visit.encounter_id)
    return this.clinicalDocuments(
      context,
      caseId,
      resource => structuredClinicalDocumentFromComposition(resource)
        ?? legacyClinicalDocumentFromComposition(resource),
    ).map(document => ({
      ...document,
      correctionSupported: !locked && clinicalDocumentContentSchema.safeParse(document.content).success,
    }))
  }

  clinicalDocuments<Content>(
    context: ActorContext,
    caseId: string,
    contentFromComposition: (resource: FhirResource) => Content | undefined,
  ) {
    const rows = this.#context.documents.listSignedDocumentsForCase(context, caseId)
    const documentsById = new Map<string, { compositionId: string; revisionNumber: number }>()
    return rows.flatMap(row => {
      const composition = this.#context.fhir.read(context, 'Composition', row.composition_id)
      const content = contentFromComposition(composition)
      if (content === undefined) return []
      const provenance = provenanceReasonSchema.parse(
        this.#context.fhir.read(context, 'Provenance', row.provenance_id),
      )
      const revisionReason = provenance.reason?.[0]?.concept.text
      const parent = row.revision_of_document_id === null
        ? undefined
        : documentsById.get(row.revision_of_document_id)
      const revisionNumber = (parent?.revisionNumber ?? 0) + 1
      documentsById.set(row.document_id, {
        compositionId: row.composition_id,
        revisionNumber,
      })
      return [{
        bundleId: row.bundle_id,
        compositionId: row.composition_id,
        compositionVersion: composition.meta?.versionId ?? '1',
        content,
        documentId: row.document_id,
        provenanceId: row.provenance_id,
        revisionNumber,
        ...(parent === undefined ? {} : { revisionOfCompositionId: parent.compositionId }),
        ...(revisionReason === undefined ? {} : { revisionReason }),
        signedAt: row.signed_at,
        ...(row.origin_snapshot_json === null ? {} : {
          originSnapshot: clinicalDocumentOriginSnapshotSchema.parse(JSON.parse(row.origin_snapshot_json)),
        }),
      }]
    })
  }

  clinicalDocumentConflictStatus(
    context: ActorContext,
    compositionId: string,
  ): NonNullable<ApiConflict['currentStatus']> {
    const source = this.#context.documents.findSignedDocumentByComposition(context, compositionId)
    if (source === undefined) return 'missing'
    return this.#context.documents.hasSignedDocumentSuccessor(context, source.document_id)
      ? 'superseded'
      : 'signed'
  }
}
