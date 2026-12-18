import { signedOriginSnapshot } from '../domain/signed-document-origin.ts'
import { clinicalNoteGroupPayloadSchema } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import { fhirResourceSchema, type FhirResource } from '@clinmesh/contracts/fhir'
import {
  cancelClinicalDocumentSignResponseSchema,
  clinicalDocumentAgentFactSchema,
  clinicalDocumentContentSchema,
  clinicalDocumentOriginSnapshotSchema,
  type ClinicalDocumentOriginSnapshot,
  clinicalDocumentDraftContentSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentRevisionResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  clinicalSignPreviewResponseSchema,
  clinicalSignResponseSchema,
  confirmClinicalVisitKindRequestSchema,
  confirmClinicalVisitKindResponseSchema,
  coreEncounterCompletionItemCodeSchema,
  encounterCompletionResponseSchema,
  firstVisitDraftResponseSchema,
  revisitDraftResponseSchema,
  type ApiConflict,
  type ClinicalDocumentContent,
  type EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { medicationRouteSchema, type MedicationRoute } from '@clinmesh/contracts/medication-safety'
import { medicationRouteConcept } from '@clinmesh/core/medication-safety'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { hasReturnOrigin } from '../domain/outpatient-rules.ts'
import {
  ExpectedVersionConflictError,
  provenanceAgents,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
} from '../../../kernel/index.ts'
import { freezeCatalogCoverageJson, readConfigInsuranceCoverage } from '../../billing/ports.ts'
import {
  clinicalDocumentBundleIdentifierSystem,
  clinicalDocumentRevisionDefinition,
  missingRevisionFields,
  clinicalSignExpectedVersionsSchema,
  clinicalVisitKindSystem,
  clinicalVisitTypes,
  documentBundleEntrySchema,
  documentDraftContentSchema,
  encounterCompletionResourceSchema,
  evaluateEncounterCompletionGate,
  fhirCanonicalBase,
  firstVisitDraftContentSchema,
  hasPendingClinicalDocumentRevisionDraft,
  legacyClinicalDocumentFromComposition,
  localFhirReferences,
  medicationCourseDefaultsSchema,
  parseCatalogMedicationPresentation,
  provenanceReasonSchema,
  revisitDraftContentSchema,
  storedDiagnosisDraftContentSchema,
  structuredClinicalDocumentFromComposition,
  structuredClinicalDocumentSections,
  xhtmlText,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type {
  OutpatientChangesetExecutionResult,
  OutpatientChangesetSignBaseline,
} from '../ports.ts'
import type { OutpatientCaseSourceService } from './outpatient-case-source-service.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

export interface OutpatientClinicalDocumentServiceOptions {
  readonly context: OutpatientWorkflowContext
  readonly caseSources: OutpatientCaseSourceService
}

/**
 * Outpatient structured & legacy clinical documents, clinical visit kind classification,
 * signing previews, revisions, and the 7-point encounter completion gate.
 */
export class OutpatientClinicalDocumentService {
  readonly #context: OutpatientWorkflowContext
  readonly #caseSources: OutpatientCaseSourceService

  constructor(options: OutpatientClinicalDocumentServiceOptions) {
    this.#context = options.context
    this.#caseSources = options.caseSources
  }

  hasSignedRoot(context: ActorContext, caseId: string): boolean {
    return this.#context.documents.findSignedDocumentRoot(context, caseId) !== undefined
  }

  readChiefComplaint(context: ActorContext, caseId: string): string {
    const draft = this.#context.documents.findStructuredDocumentDraft(context, caseId)
    if (draft) {
      const content = clinicalDocumentDraftContentSchema.parse(JSON.parse(draft.content_json))
      if (content.chiefComplaint !== undefined) return content.chiefComplaint
    }
    // 沿用病历详情的签署顺序，跳过旧版非结构化文书。主诉无需读取签署来源。
    const rows = this.#context.documents.listSignedDocumentsForCase(context, caseId)
    const compositions = this.#context.fhir.readBatch(context, 'Composition', rows.map(row => row.composition_id))
    for (const row of rows.reverse()) {
      const composition = compositions.get(row.composition_id)
      if (!composition) throw new WorkflowError('WORKFLOW_CONFLICT', '找不到已签署的病历')
      const content = structuredClinicalDocumentFromComposition(composition)
      if (content) return content.chiefComplaint
    }
    return ''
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
    const primaryDiagnosisConfirmed = diagnosis?.entries.some(entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed') === true
    const documents = this.structuredClinicalDocuments(context, outpatientCase.case_id)
    const signedDocument = documents.at(-1)
    const reportClosure = this.#context.reportClosure.evaluate(context, outpatientCase.case_id, signing)
    const reports = this.#context.hasDiagnostics ? this.#context.diagnostics.visitReports(context, outpatientCase.case_id) : []
    const medicationConclusion = this.#context.medicationConclusion.evaluate(
      context,
      outpatientCase.case_id,
    )
    const medicationConclusionRecorded = !medicationConclusion.enforced || medicationConclusion.recorded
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
    const hasPendingDiagnosisDraft = diagnosisState?.draft_json !== null
      && diagnosisState?.draft_json !== undefined
      && storedDiagnosisDraftContentSchema.parse(JSON.parse(diagnosisState.draft_json)).entries.length > 0
    const basePolicy = evaluateEncounterCompletionGate({
      encounterId,
      encounterStatus: encounter.status,
      encounterVersion: encounter.meta.versionId,
      primaryDiagnosisConfirmed,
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
    const extraItems = this.#context.encounterCompletionExtension?.evaluateCompletionConditions(
      context,
      outpatientCase.case_id,
    ) ?? []
    if (extraItems.length === 0) return basePolicy
    const allItems = [...basePolicy.items]
    for (const item of extraItems) {
      const existing = allItems.findIndex(candidate => candidate.code === item.code)
      if (existing < 0) allItems.push(item)
      else if (item.status === 'incomplete') allItems[existing] = item
    }
    return {
      ...basePolicy,
      canComplete: encounter.status === 'in-progress'
        && allItems.every(item => item.status === 'complete'),
      items: allItems,
    }
  }

  encounterCompletionPreview(context: ActorContext, encounterId: string): EncounterCompletionPreview {
    this.#context.assertRole(context, ['outpatient-doctor'])
    return this.encounterCompletionPolicy(context, encounterId)
  }

  async completeEncounter(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): Promise<CommandResponse<z.infer<typeof encounterCompletionResponseSchema.shape.data>>> {
    const expectedReference = `Encounter/${input.encounterId}`
    const invocation = {
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        const access = this.#context.assertCaseReadable(input.context, outpatientCase.case_id, outpatientCase.patient_id)
        if (access.source !== 'personal-responsibility' || access.handoffReadonly) {
          throw new WorkflowError('ROLE_NOT_ALLOWED', '当前执业岗位无权完诊该门诊病例')
        }
        if (
          Object.keys(input.expectedVersions).length !== 1
          || input.expectedVersions[expectedReference] === undefined
        ) {
          throw new WorkflowError(
            'WORKFLOW_CONFLICT',
            `Expected versions must contain only ${expectedReference}`,
          )
        }
      },
      context: input.context,
      dataSchema: encounterCompletionResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
      operation: 'encounter.complete',
    }
    const replay = this.#context.commands.replayIfExists(invocation)
    if (replay) return replay
    invocation.authorize()
    const caseId = this.#context.caseByEncounter(input.context, input.encounterId).case_id
    const pending = this.#context.hasDiagnostics && this.#context.diagnostics.pendingSameVisitReview(input.context, caseId)
    const review = pending && pending.length
      ? await this.#context.diagnostics.prepareSameVisitReview(input.context, caseId, pending)
      : undefined
    return this.#context.commands.execute(invocation, transaction => {
      this.#context.assertExpectedVersions(input.expectedVersions, [expectedReference])
      const reviewEffects = review?.(`complete:${input.idempotencyKey}`) ?? []
      const policy = this.encounterCompletionPolicy(input.context, input.encounterId, false)
      if (!policy.canComplete) {
        const incompleteItems = policy.items.filter(item => item.status === 'incomplete')
        const missing = incompleteItems.map(item => item.statusText)
        const coreCodes = new Set<string>(coreEncounterCompletionItemCodeSchema.options)
        const hasExtensionBlock = incompleteItems.some(item => !coreCodes.has(item.code))
        const incompleteCodes = incompleteItems.map(item => item.code)
        throw new WorkflowError(
          'ENCOUNTER_COMPLETION_BLOCKED',
          missing.length === 0
            ? '该就诊当前不可完诊'
            : hasExtensionBlock
              ? `完诊条件未满足：${missing.join('；')}（${incompleteCodes.join(', ')}）`
              : `完诊条件未满足：${missing.join('；')}`,
          undefined,
          undefined,
          undefined,
          hasExtensionBlock ? { blockedConditions: incompleteCodes } : undefined,
        )
      }
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      const quality = this.#context.hasCds
        ? this.#context.cds.enforceClinicalQuality(input.context, {
            check: this.#context.cds.evaluateOutpatientCompletionQuality(input.context, {
              caseId: outpatientCase.case_id,
              encounterId: input.encounterId,
            }),
            operation: 'encounter.complete',
            override: input.clinicalOverride,
            patientId: outpatientCase.patient_id,
            subjectReference: expectedReference,
          })
        : { effects: [] as CommandEffect[], receipt: undefined }
      const encounter = encounterCompletionResourceSchema.parse(
        transaction.fhir.read(input.context, 'Encounter', input.encounterId),
      )
      const completedAt = this.#context.virtualTime(input.context)
      const completedEncounter = encounterCompletionResourceSchema.parse(
        transaction.fhir.update(input.context, {
          ...encounter,
          status: 'completed',
          actualPeriod: {
            ...encounter.actualPeriod,
            end: completedAt,
          },
        }, encounter.meta.versionId),
      )
      const handoffEffects = this.#context.reportClosureExtension?.handoff?.(input.context, {
        caseId: outpatientCase.case_id,
        encounterId: input.encounterId,
        patientId: outpatientCase.patient_id,
        organizationId: outpatientCase.department_id,
        completedAt,
      }) ?? []
      this.#context.careTeamWrite?.completeOutpatientAttending(input.context, {
        caseId: outpatientCase.case_id,
        endedAt: completedAt,
      })
      this.#context.agentActionProposalLifecycle?.expirePendingProposalsForSubject(input.context, {
        subjectKind: 'outpatient',
        subjectId: outpatientCase.case_id,
        expiredAt: completedAt,
      })
      this.#context.encounterCompletionExtension?.onEncounterCompleted(input.context, {
        caseId: outpatientCase.case_id,
        encounterId: input.encounterId,
        completedAt,
      })
      if (
        !this.#context.requiresLocalPayment
        && this.#context.hasPharmacy
        && outpatientCase.status !== 'awaiting-dispense'
        && outpatientCase.status !== 'completed'
        && this.#context.pharmacy.hasActiveUndispensedPrescription(input.context, outpatientCase.case_id)
      ) {
        const conclusion = this.#context.pharmacy.medicationConclusionState(input.context, outpatientCase.case_id)
        const prescription = conclusion?.prescription
        const isExternalElectronic = prescription?.items.every(
          item => item.referenceProduct !== undefined,
        ) === true
        if (prescription !== undefined && !isExternalElectronic) {
          this.#context.cases.updateCaseStatus(input.context, {
            caseId: outpatientCase.case_id,
            status: 'awaiting-dispense',
            updatedAt: completedAt,
          })
          transaction.enqueue({
            dedupKey: `pharmacy-ready:${outpatientCase.case_id}:${prescription.id}`,
            kind: 'pharmacy.ready',
            payload: {
              caseId: outpatientCase.case_id,
              prescriptionId: prescription.id,
            },
          })
        }
      }
      return {
        data: {
          completedAt,
          encounterId: input.encounterId,
          encounterVersion: completedEncounter.meta.versionId,
          status: 'completed' as const,
        },
        effects: [{
          kind: 'updated' as const,
          reference: `Encounter/${input.encounterId}`,
          versionId: completedEncounter.meta.versionId,
        }, ...reviewEffects, ...handoffEffects, ...quality.effects],
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  saveRevisitDraft(input: {
    context: ActorContext
    draft: {
      diagnosis: { code: string; display: string }
      document: { assessment: string; plan: string }
      expectedVersions: {
        documentDraft: number
        prescription: number
        revisitDraft: number
      }
      medications: Array<{
        catalogItemId: string
        doseText: string
        frequencyCode: string
        quantity: number
        routeCode: MedicationRoute
      }>
    }
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<{
    conditionId: string
    documentDraftVersion: number
    medicationRequestIds: string[]
    prescriptionId: string
    prescriptionNumber: string
    prescriptionVersion: number
    revisitDraftVersion: number
  }> {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: revisitDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, ...input.draft },
      operation: 'encounter.save-revisit-draft',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      if (outpatientCase.status !== 'revisit-draft') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not in revisit drafting')
      }
      this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      this.#context.assertNoIndependentDiagnosisOwner(input.context, outpatientCase.case_id)
      this.#context.assertNoIndependentPrescriptionOwner(input.context, outpatientCase.case_id)
      const currentDrafts = this.#context.documents.listLegacyRevisitDrafts(input.context, outpatientCase.case_id)
      const draftVersions = new Map(currentDrafts.map(draft => [draft.draft_kind, draft.version]))
      const existingPrescription = this.#context.pharmacy.readLegacyCasePrescription(
        input.context,
        outpatientCase.case_id,
      )
      if (
        (draftVersions.get('revisit') ?? 0) !== input.draft.expectedVersions.revisitDraft
        || (draftVersions.get('document') ?? 0) !== input.draft.expectedVersions.documentDraft
        || (existingPrescription?.version ?? 0) !== input.draft.expectedVersions.prescription
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'One or more revisit draft versions are stale')
      }
      if (existingPrescription !== undefined && existingPrescription.status !== 'draft') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The prescription is no longer editable')
      }
      const medicationCatalog = input.draft.medications.map(medication => {
        const catalog = this.#context.catalogItem(input.context, medication.catalogItemId, 'medication')
        const config = medicationCourseDefaultsSchema.parse(JSON.parse(catalog.config_json ?? '{}'))
        const presentation = parseCatalogMedicationPresentation(catalog.config_json)
        return {
          ...medication,
          catalog,
          courseDays: config.defaultCourseDays ?? 1,
          snapshot: JSON.stringify({
            code: catalog.code,
            display: catalog.name_zh,
            id: catalog.item_id,
            ...(presentation.packageDescription === undefined ? {} : { packageDescription: presentation.packageDescription }),
            sourceLocator: 'operational:outpatient_catalog',
            ...(presentation.strength === undefined ? {} : { strength: presentation.strength }),
            system: 'urn:clinmesh:operational:medication',
            ...(presentation.unit === undefined ? {} : { unit: presentation.unit }),
            version: String(catalog.version),
          }),
        }
      })
      this.#context.pharmacy.assertMedicationCatalogRules(
        medicationCatalog.map(medication => ({
          catalogItemId: medication.catalogItemId,
          configJson: medication.catalog.config_json,
          courseDays: medication.courseDays,
          doseText: medication.doseText,
          frequencyCode: medication.frequencyCode,
          nameZh: medication.catalog.name_zh,
          quantity: medication.quantity,
          routeCode: medication.routeCode,
        })),
        undefined,
        [input.draft.diagnosis.code],
      )
      this.#context.pharmacy.assertMedicationAllergies(
        input.context,
        outpatientCase.patient_id,
        medicationCatalog.map(medication => medication.catalog),
      )
      const revisitContent = currentDrafts.find(draft => draft.draft_kind === 'revisit')
      const existingConditionId = revisitContent === undefined
        ? undefined
        : revisitDraftContentSchema.parse(JSON.parse(revisitContent.content_json)).conditionId
      if (existingPrescription !== undefined && existingConditionId === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The revisit draft dependencies are incomplete')
      }
      const conditionId = existingConditionId ?? uuidv7()
      const prescriptionId = existingPrescription?.prescription_id ?? uuidv7()
      const now = this.#context.virtualTime(input.context)
      const prescriptionCount = this.#context.pharmacy.countEpochPrescriptions(input.context) + 1
      const prescriptionNumber = existingPrescription?.prescription_number
        ?? `CM-RX-${now.slice(0, 10).replaceAll('-', '')}-${String(prescriptionCount).padStart(4, '0')}`
      let condition: FhirResource
      let conditionEffectKind: 'created' | 'updated'
      if (existingConditionId === undefined) {
        condition = transaction.fhir.create(input.context, {
          resourceType: 'Condition',
          id: conditionId,
          clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
          verificationStatus: { coding: [{ code: 'provisional', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
          code: { coding: [{ code: input.draft.diagnosis.code, display: input.draft.diagnosis.display, system: 'http://hl7.org/fhir/sid/icd-10' }] },
          subject: { reference: `Patient/${outpatientCase.patient_id}` },
          encounter: { reference: `Encounter/${input.encounterId}` },
          recordedDate: now,
          recorder: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
        })
        conditionEffectKind = 'created'
      } else {
        const currentCondition = transaction.fhir.read(input.context, 'Condition', conditionId)
        if (input.expectedVersions[`Condition/${conditionId}`] !== currentCondition.meta?.versionId) {
          throw new WorkflowError('WORKFLOW_CONFLICT', 'The diagnosis draft version is stale')
        }
        condition = transaction.fhir.update(input.context, {
          ...currentCondition,
          code: { coding: [{ code: input.draft.diagnosis.code, display: input.draft.diagnosis.display, system: 'http://hl7.org/fhir/sid/icd-10' }] },
          recorder: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
        }, currentCondition.meta?.versionId ?? '1')
        conditionEffectKind = 'updated'
      }
      if (existingPrescription === undefined) {
        this.#context.pharmacy.insertLegacyDraftPrescription(input.context, {
          prescriptionId,
          caseId: outpatientCase.case_id,
          prescriptionNumber,
          authoredBy: input.context.actorId,
          authoredAt: now,
        })
      } else {
        const updated = this.#context.pharmacy.incrementLegacyDraftPrescriptionVersion(
          input.context,
          prescriptionId,
          existingPrescription.version,
        )
        if (!updated) throw new WorkflowError('WORKFLOW_CONFLICT', 'The prescription draft version is stale')
      }
      const existingItemIds = existingPrescription === undefined
        ? []
        : this.#context.pharmacy.listLegacyPrescriptionItemIds(input.context, prescriptionId)
      const medicationEffects: Array<{ kind: 'created' | 'updated'; resource: FhirResource }> = []
      const medicationRequests = medicationCatalog.map((medication, index) => {
        const existingItemId = existingItemIds[index]
        const medicationRequestId = existingItemId ?? uuidv7()
        const requestContent = {
          status: 'draft',
          intent: 'order',
          medication: { reference: { reference: `Medication/${medication.catalogItemId}` } },
          subject: { reference: `Patient/${outpatientCase.patient_id}` },
          encounter: { reference: `Encounter/${input.encounterId}` },
          authoredOn: now,
          requester: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
          dosageInstruction: [{
            route: medicationRouteConcept(medication.routeCode),
            text: `${medication.doseText} ${medication.frequencyCode}`,
          }],
          dispenseRequest: { quantity: { value: medication.quantity } },
          groupIdentifier: {
            system: 'https://caizongyuan.github.io/clinmesh/fhir/prescription-number',
            value: prescriptionNumber,
          },
        }
        let resource: FhirResource
        if (existingItemId === undefined) {
          resource = transaction.fhir.create(input.context, {
            resourceType: 'MedicationRequest',
            id: medicationRequestId,
            ...requestContent,
          })
          this.#context.pharmacy.insertLegacyPrescriptionItem(input.context, {
            prescriptionId,
            medicationRequestId,
            medicationId: medication.catalogItemId,
            snapshotJson: medication.snapshot,
            quantity: medication.quantity,
            doseText: medication.doseText,
            frequencyCode: medication.frequencyCode,
            routeCode: medication.routeCode,
            courseDays: medication.courseDays,
          })
          medicationEffects.push({ kind: 'created', resource })
        } else {
          const currentRequest = transaction.fhir.read(input.context, 'MedicationRequest', medicationRequestId)
          if (input.expectedVersions[`MedicationRequest/${medicationRequestId}`] !== currentRequest.meta?.versionId) {
            throw new WorkflowError('WORKFLOW_CONFLICT', 'A medication request draft version is stale')
          }
          resource = transaction.fhir.update(input.context, {
            ...currentRequest,
            ...requestContent,
          }, currentRequest.meta?.versionId ?? '1')
          this.#context.pharmacy.updateLegacyPrescriptionItem(input.context, {
            prescriptionId,
            medicationRequestId,
            medicationId: medication.catalogItemId,
            snapshotJson: medication.snapshot,
            quantity: medication.quantity,
            doseText: medication.doseText,
            frequencyCode: medication.frequencyCode,
            routeCode: medication.routeCode,
            courseDays: medication.courseDays,
          })
          medicationEffects.push({ kind: 'updated', resource })
        }
        return resource
      })
      for (const removedItemId of existingItemIds.slice(medicationCatalog.length)) {
        const currentRequest = transaction.fhir.read(input.context, 'MedicationRequest', removedItemId)
        if (input.expectedVersions[`MedicationRequest/${removedItemId}`] !== currentRequest.meta?.versionId) {
          throw new WorkflowError('WORKFLOW_CONFLICT', 'A removed medication request draft version is stale')
        }
        const cancelled = transaction.fhir.update(input.context, {
          ...currentRequest,
          status: 'cancelled',
        }, currentRequest.meta?.versionId ?? '1')
        this.#context.pharmacy.deleteLegacyPrescriptionItem(input.context, prescriptionId, removedItemId)
        medicationEffects.push({ kind: 'updated', resource: cancelled })
      }
      const nextRevisitDraftVersion = input.draft.expectedVersions.revisitDraft + 1
      const nextDocumentDraftVersion = input.draft.expectedVersions.documentDraft + 1
      const compositionDraft = fhirResourceSchema.parse({
        resourceType: 'Composition',
        id: `draft-composition-${outpatientCase.case_id}`,
        status: 'preliminary',
        type: { text: 'Synthetic outpatient clinical note draft' },
        subject: [{ reference: `Patient/${outpatientCase.patient_id}` }],
        encounter: { reference: `Encounter/${input.encounterId}` },
        date: now,
        author: [{ reference: `PractitionerRole/${input.context.practitionerRoleId}` }],
        title: '门诊病历草稿',
        section: [
          {
            title: '评估',
            text: {
              status: 'generated',
              div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(input.draft.document.assessment)}</div>`,
            },
          },
          {
            title: '计划',
            text: {
              status: 'generated',
              div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(input.draft.document.plan)}</div>`,
            },
          },
        ],
      })
      this.#context.documents.upsertLegacyClinicalDraft(input.context, {
        caseId: outpatientCase.case_id,
        draftKind: 'revisit',
        version: nextRevisitDraftVersion,
        contentJson: JSON.stringify({ diagnosis: input.draft.diagnosis, conditionId }),
        updatedBy: input.context.actorId,
        updatedAt: now,
      })
      this.#context.documents.upsertLegacyClinicalDraft(input.context, {
        caseId: outpatientCase.case_id,
        draftKind: 'document',
        version: nextDocumentDraftVersion,
        contentJson: JSON.stringify({
          ...input.draft.document,
          composition: compositionDraft,
          diagnosis: input.draft.diagnosis,
          medicationRequestIds: medicationRequests.map(resource => resource.id),
        }),
        updatedBy: input.context.actorId,
        updatedAt: now,
      })
      this.#context.cases.bindRevisitPrescription(input.context, outpatientCase.case_id, prescriptionId, now)
      return {
        data: {
          conditionId,
          documentDraftVersion: nextDocumentDraftVersion,
          medicationRequestIds: medicationRequests.map(resource => resource.id),
          prescriptionId,
          prescriptionNumber,
          prescriptionVersion: (existingPrescription?.version ?? 0) + 1,
          revisitDraftVersion: nextRevisitDraftVersion,
        },
        effects: [
          { kind: conditionEffectKind, resource: condition },
          ...medicationEffects,
        ].map(effect => ({
          kind: effect.kind,
          reference: `${effect.resource.resourceType}/${effect.resource.id}`,
          versionId: effect.resource.meta?.versionId ?? '1',
        })),
      }
    })
  }

  previewClinicalSign(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersions: {
      documentDraft: number
      prescription: number
      revisitDraft: number
    }
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: clinicalSignPreviewResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersions: input.expectedDraftVersions,
      },
      operation: 'encounter.preview-clinical-sign',
    }, () => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      if (outpatientCase.status !== 'revisit-draft') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not ready for signing')
      }
      this.#assertNoConsultationForLegacySigning(input.context, outpatientCase.case_id)
      if (this.hasSignedRoot(input.context, outpatientCase.case_id)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document is already signed')
      }
      this.#context.assertExpectedVersions(
        input.expectedVersions,
        this.clinicalExpectedReferences(
          input.context,
          outpatientCase.case_id,
          input.encounterId,
          outpatientCase.doctor_task_id,
        ),
      )
      const drafts = this.#context.documents.listLegacyRevisitDrafts(input.context, outpatientCase.case_id)
      const draftMap = new Map(drafts.map(draft => [draft.draft_kind, draft]))
      const prescription = this.#context.pharmacy.readLegacyDraftPrescriptionByCase(
        input.context,
        outpatientCase.case_id,
      )
      if (
        draftMap.get('revisit')?.version !== input.expectedDraftVersions.revisitDraft
        || draftMap.get('document')?.version !== input.expectedDraftVersions.documentDraft
        || prescription?.version !== input.expectedDraftVersions.prescription
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The clinical signing dependency versions are stale')
      }
      const medications = this.#context.pharmacy.listLegacyPrescriptionItemsWithCatalog(
        input.context,
        prescription.prescription_id,
      )
      if (medications.length === 0) throw new WorkflowError('CATALOG_CONFLICT', 'The prescription has no active medication')
      const revisit = revisitDraftContentSchema.parse(JSON.parse(draftMap.get('revisit')!.content_json))
      const document = documentDraftContentSchema.parse(JSON.parse(draftMap.get('document')!.content_json))
      this.#context.pharmacy.assertMedicationCatalogRules(
        medications.map(medication => ({
          catalogItemId: medication.medication_id,
          configJson: medication.config_json,
          courseDays: medication.course_days,
          doseText: medication.dose_text,
          frequencyCode: medication.frequency_code,
          nameZh: medication.name_zh,
          quantity: medication.quantity,
          routeCode: medicationRouteSchema.parse(medication.route_code),
        })),
        undefined,
        [revisit.diagnosis.code],
      )
      this.#context.pharmacy.assertMedicationAllergies(input.context, outpatientCase.patient_id, medications)
      const medicationTotalFen = medications.reduce(
        (total, medication) => total + medication.price_fen * medication.quantity,
        0,
      )
      const previewId = uuidv7()
      const commitToken = `${previewId}.${this.#context.hashToken(`clinical-sign:${previewId}`)}`
      const expiresAt = new Date(Date.parse(this.#context.virtualTime(input.context)) + 5 * 60_000).toISOString()
      const summary = {
        diagnosis: { code: revisit.diagnosis.code, display: revisit.diagnosis.display },
        document: { assessment: document.assessment, plan: document.plan },
        medications: medications.map(medication => ({
          medicationId: medication.medication_id,
          medicationRequestId: medication.medication_request_id,
          nameEn: medication.name_en,
          nameZh: medication.name_zh,
          quantity: medication.quantity,
          subtotalFen: medication.price_fen * medication.quantity,
          unitPriceFen: medication.price_fen,
        })),
      }
      this.#context.documents.insertLegacySignPreview(input.context, {
        previewId,
        caseId: outpatientCase.case_id,
        expectedVersionsJson: JSON.stringify(input.expectedDraftVersions),
        summaryJson: JSON.stringify(summary),
        medicationTotalFen,
        tokenHash: this.#context.hashToken(commitToken),
        expiresAt,
      })
      return {
        data: { commitToken, expiresAt, medicationTotalFen, previewId, summary },
        effects: [{
          kind: 'created',
          reference: `ClinicalSignPreview/${previewId}`,
          versionId: '1',
        }],
      }
    })
  }

  signAndComplete(input: {
    commitToken: string
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: clinicalSignResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        commitToken: input.commitToken,
        encounterId: input.encounterId,
        previewId: input.previewId,
      },
      operation: 'encounter.sign-and-complete',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const preview = this.#context.documents.findLegacySignPreviewWithCase(input.context, input.previewId)
      if (
        preview === undefined
        || preview.consumed_at !== null
        || preview.encounter_id !== input.encounterId
        || preview.case_status !== 'revisit-draft'
        || preview.prescription_id === null
        || preview.doctor_task_id === null
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The clinical signing preview is unavailable')
      }
      this.#assertNoConsultationForLegacySigning(input.context, preview.case_id)
      if (this.hasSignedRoot(input.context, preview.case_id)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document is already signed')
      }
      this.#context.assertExpectedVersions(
        input.expectedVersions,
        this.clinicalExpectedReferences(
          input.context,
          preview.case_id,
          preview.encounter_id,
          preview.doctor_task_id,
        ),
      )
      if (preview.token_hash !== this.#context.hashToken(input.commitToken)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The clinical signing token is invalid')
      }
      if (Date.parse(preview.expires_at) < Date.parse(this.#context.virtualTime(input.context))) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The clinical signing preview has expired')
      }
      const expectedDrafts = clinicalSignExpectedVersionsSchema.parse(JSON.parse(preview.expected_versions_json))
      const drafts = this.#context.documents.listLegacyRevisitDrafts(input.context, preview.case_id)
      const draftMap = new Map(drafts.map(draft => [draft.draft_kind, draft]))
      const prescription = this.#context.pharmacy.readLegacyDraftPrescriptionById(
        input.context,
        preview.prescription_id,
      )
      if (
        draftMap.get('revisit')?.version !== expectedDrafts.revisitDraft
        || draftMap.get('document')?.version !== expectedDrafts.documentDraft
        || prescription?.version !== expectedDrafts.prescription
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The clinical signing dependencies changed after preview')
      }
      const revisitDraft = revisitDraftContentSchema.parse(JSON.parse(draftMap.get('revisit')?.content_json ?? '{}'))
      const documentDraft = documentDraftContentSchema.parse(JSON.parse(draftMap.get('document')?.content_json ?? '{}'))
      const medicationRows = this.#context.pharmacy.listLegacyPrescriptionItemsWithCatalog(
        input.context,
        preview.prescription_id,
      )
      this.#context.pharmacy.assertMedicationCatalogRules(
        medicationRows.map(medication => ({
          catalogItemId: medication.medication_id,
          configJson: medication.config_json,
          courseDays: medication.course_days,
          doseText: medication.dose_text,
          frequencyCode: medication.frequency_code,
          nameZh: medication.name_zh,
          quantity: medication.quantity,
          routeCode: medicationRouteSchema.parse(medication.route_code),
        })),
        undefined,
        [revisitDraft.diagnosis.code],
      )
      const medicationTotalFen = medicationRows.reduce(
        (total, medication) => total + medication.price_fen * medication.quantity,
        0,
      )
      if (medicationTotalFen !== preview.medication_total_fen || medicationRows.length === 0) {
        throw new WorkflowError('CATALOG_CONFLICT', 'The medication catalog changed after preview')
      }
      this.#context.pharmacy.assertMedicationAllergies(input.context, preview.patient_id, medicationRows)
      const now = this.#context.virtualTime(input.context)
      const condition = transaction.fhir.read(input.context, 'Condition', revisitDraft.conditionId)
      const signedCondition = transaction.fhir.update(input.context, {
        ...condition,
        verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
      }, condition.meta?.versionId ?? '1')
      const signedMedicationRequests = medicationRows.map(medication => {
        const request = transaction.fhir.read(input.context, 'MedicationRequest', medication.medication_request_id)
        return transaction.fhir.update(input.context, {
          ...request,
          status: 'active',
        }, request.meta?.versionId ?? '1')
      })
      this.#context.pharmacy.markLegacyPrescriptionSigned(input.context, preview.prescription_id, now)
      for (const medication of medicationRows) {
        this.#context.pharmacy.freezeLegacyPrescriptionItemCoverage(
          input.context,
          preview.prescription_id,
          medication.medication_request_id,
          medication.price_fen,
          freezeCatalogCoverageJson(
            `synthetic-med:${medication.medication_id}`,
            `item-v${medication.version}`,
            readConfigInsuranceCoverage(medication.config_json),
          ),
        )
      }
      const requiresLocalPayment = this.#context.requiresLocalPayment
      const chargeItemId = uuidv7()
      const chargeId = uuidv7()
      const chargeItem = requiresLocalPayment
        ? transaction.fhir.create(input.context, {
            resourceType: 'ChargeItem',
            id: chargeItemId,
            status: 'billable',
            code: { text: `Prescription ${prescription.prescription_number}` },
            subject: { reference: `Patient/${preview.patient_id}` },
            encounter: { reference: `Encounter/${preview.encounter_id}` },
            account: [{ reference: `Account/${preview.account_id}` }],
            occurrenceDateTime: now,
            quantity: { value: medicationRows.reduce((total, medication) => total + medication.quantity, 0) },
            ...(new Set(medicationRows.map(medication => medication.price_fen)).size === 1
              ? {
                  unitPriceComponent: {
                    amount: { currency: 'CNY', value: (medicationRows[0]?.price_fen ?? 0) / 100 },
                  },
                }
              : {}),
            totalPriceComponent: { amount: { currency: 'CNY', value: medicationTotalFen / 100 } },
          }, { sourceModule: 'billing' })
        : undefined
      const compositionId = uuidv7()
      const composition = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Composition',
        id: compositionId,
        status: 'final',
        type: { text: 'Synthetic outpatient clinical note' },
        subject: [{ reference: `Patient/${preview.patient_id}` }],
        encounter: { reference: `Encounter/${preview.encounter_id}` },
        date: now,
        author: [{ reference: `PractitionerRole/${input.context.practitionerRoleId}` }],
        title: '门诊病历',
        section: [
          {
            title: '诊断',
            text: { status: 'generated', div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(revisitDraft.diagnosis.display)}</div>` },
            entry: [{ reference: `Condition/${signedCondition.id}` }],
          },
          {
            title: '评估',
            text: { status: 'generated', div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(documentDraft.assessment)}</div>` },
          },
          {
            title: '计划',
            text: { status: 'generated', div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(documentDraft.plan)}</div>` },
            entry: signedMedicationRequests.map(request => ({ reference: `MedicationRequest/${request.id}` })),
          },
        ],
      })
      const bundleId = uuidv7()
      const bundle = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Bundle',
        id: bundleId,
        type: 'document',
        timestamp: now,
        entry: [composition, signedCondition, ...signedMedicationRequests].map(resource => ({
          fullUrl: `${fhirCanonicalBase}/${resource.resourceType}/${resource.id}`,
          resource,
        })),
      })
      const provenanceId = uuidv7()
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: provenanceId,
        target: [
          { reference: `Composition/${compositionId}` },
          { reference: `Bundle/${bundleId}` },
        ],
        recorded: now,
        activity: { text: 'Clinical document signing and Encounter completion' },
        agent: provenanceAgents(input.context, 'Author and signer'),
      })
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      const completedEncounter = transaction.fhir.update(input.context, {
        ...encounter,
        status: 'completed',
        actualPeriod: {
          ...((typeof encounter.actualPeriod === 'object' && encounter.actualPeriod !== null)
            ? encounter.actualPeriod as Record<string, unknown>
            : {}),
          end: now,
        },
      }, encounter.meta?.versionId ?? '1')
      const task = transaction.fhir.read(input.context, 'Task', preview.doctor_task_id)
      const completedTask = transaction.fhir.update(input.context, {
        ...task,
        status: 'completed',
        executionPeriod: {
          ...((typeof task.executionPeriod === 'object' && task.executionPeriod !== null)
            ? task.executionPeriod as Record<string, unknown>
            : {}),
          end: now,
        },
      }, task.meta?.versionId ?? '1')
      if (requiresLocalPayment) {
        this.#context.billing.recordOutpatientPrescriptionCharge(input.context, {
          chargeId,
          caseId: preview.case_id,
          accountId: preview.account_id,
          chargeItemId,
          sourceReference: `Prescription/${preview.prescription_id}`,
          quantity: medicationRows.reduce((total, medication) => total + medication.quantity, 0),
          unitPriceFen: medicationRows.length === 1 ? medicationRows[0]?.price_fen ?? 0 : medicationTotalFen,
          totalFen: medicationTotalFen,
          createdAt: now,
        })
      }
      const nextCaseStatus = requiresLocalPayment
        ? 'awaiting-medication-payment' as const
        : this.#context.hasPharmacy
          ? 'awaiting-dispense' as const
          : 'completed' as const
      const documentId = uuidv7()
      this.#context.documents.insertSignedClinicalDocument(input.context, {
        documentId,
        caseId: preview.case_id,
        compositionId,
        bundleId,
        provenanceId,
        signedBy: input.context.actorId,
        signedAt: now,
      })
      this.#context.documents.consumeLegacySignPreview(input.context, input.previewId, now)
      this.#context.cases.updateCaseStatus(input.context, {
        caseId: preview.case_id,
        status: nextCaseStatus,
        updatedAt: now,
        expectedStatus: 'revisit-draft',
      })
      if (!requiresLocalPayment && this.#context.hasPharmacy) {
        transaction.enqueue({
          dedupKey: `pharmacy:${preview.prescription_id}`,
          kind: 'pharmacy.ready',
          payload: {
            caseId: preview.case_id,
            prescriptionId: preview.prescription_id,
          },
        })
      }
      this.#context.cases.markRegistrationCompleted(input.context, preview.case_id)
      this.#context.careTeamWrite?.completeOutpatientAttending(input.context, {
        caseId: preview.case_id,
        endedAt: now,
      })
      this.#context.agentActionProposalLifecycle?.expirePendingProposalsForSubject(input.context, {
        subjectKind: 'outpatient',
        subjectId: preview.case_id,
        expiredAt: now,
      })
      const created = [...(chargeItem === undefined ? [] : [chargeItem]), composition, bundle, provenance]
      const updated = [signedCondition, ...signedMedicationRequests, completedEncounter, completedTask]
      return {
        data: {
          bundleId,
          ...(requiresLocalPayment ? { chargeItemId } : {}),
          compositionId,
          encounterId: input.encounterId,
          encounterVersion: completedEncounter.meta?.versionId ?? '7',
          provenanceId,
          status: nextCaseStatus,
        },
        effects: [
          ...created.map(resource => ({
            kind: 'created' as const,
            reference: `${resource.resourceType}/${resource.id}`,
            versionId: resource.meta?.versionId ?? '1',
          })),
          ...updated.map(resource => ({
            kind: 'updated' as const,
            reference: `${resource.resourceType}/${resource.id}`,
            versionId: resource.meta?.versionId ?? '2',
          })),
        ],
      }
    })
  }

  reviseClinicalDocument(input: {
    compositionId: string
    context: ActorContext
    originSnapshot?: ClinicalDocumentOriginSnapshot | undefined
    draftingAgentActorIds?: readonly string[] | undefined
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    revision:
      | { assessment: string; plan: string }
      | { document: ClinicalDocumentContent }
  }) {
    const revision = clinicalDocumentRevisionDefinition(input.revision, input.reason)
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const source = this.#context.documents.findSignedDocumentRevisionSourceByComposition(
          input.context,
          input.compositionId,
        )
        if (source === undefined) {
          throw new WorkflowError('WORKFLOW_CONFLICT', 'The signed clinical document was not found', {
            currentStatus: 'missing',
            owner: 'clinical-document',
            resource: `Composition/${input.compositionId}`,
          })
        }
        if (this.#context.accessJudgment !== undefined) {
          const decision = this.#context.accessJudgment.evaluateSubjectAccess(input.context, {
            subjectKind: 'outpatient',
            subjectId: source.case_id,
            patientId: source.patient_id,
          })
          if (decision.source !== 'personal-responsibility' || decision.handoffReadonly) {
            throw new WorkflowError(
              'ROLE_NOT_ALLOWED',
              'Only the doctor responsible for the outpatient case can revise its Clinical Document',
            )
          }
          return
        }
        if (source.practitioner_role_id !== input.context.practitionerRoleId) {
          throw new WorkflowError(
            'ROLE_NOT_ALLOWED',
            'Only the doctor responsible for the outpatient case can revise its Clinical Document',
          )
        }
      },
      context: input.context,
      dataSchema: clinicalDocumentRevisionResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        compositionId: input.compositionId,
        reason: input.reason,
        ...revision.payload,
      },
      mapExpectedVersionConflict: error => this.#context.expectedVersionWorkflowError(error, {
        code: 'WORKFLOW_CONFLICT',
        currentStatus: this.clinicalDocumentConflictStatus(input.context, input.compositionId),
        message: 'A Clinical Document resource version has changed',
        owner: 'clinical-document',
        resource: `Composition/${input.compositionId}`,
      }),
      operation: 'clinical-document.revise',
    }, transaction => {
      const source = this.#context.documents.findSignedDocumentRevisionSourceByComposition(
        input.context,
        input.compositionId,
      )
      if (source === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The signed clinical document was not found', {
          currentStatus: 'missing',
          owner: 'clinical-document',
          resource: `Composition/${input.compositionId}`,
        })
      }
      if (this.#hasReturnVisit(input.context, source.patient_id, source.encounter_id)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', '已建立回诊病例，请在新就诊记录中书写')
      }
      if (this.#context.documents.hasSignedDocumentSuccessor(input.context, source.document_id)) {
        throw new WorkflowError(
          'WORKFLOW_CONFLICT',
          'The Clinical Document is superseded; only the latest version can be revised',
          {
            currentStatus: 'superseded',
            owner: 'clinical-document',
            resource: `Composition/${input.compositionId}`,
          },
        )
      }
      this.#context.assertExpectedVersions(input.expectedVersions, [
        `Composition/${input.compositionId}`,
        `Encounter/${source.encounter_id}`,
      ])
      const originalComposition = transaction.fhir.read(input.context, 'Composition', input.compositionId)
      const originalBundle = transaction.fhir.read(input.context, 'Bundle', source.bundle_id)
      const structuredSource = structuredClinicalDocumentFromComposition(originalComposition)
      if (revision.kind === 'structured' && structuredSource === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The structured Clinical Document was not found')
      }
      if (revision.kind === 'legacy' && structuredSource !== undefined) {
        throw new WorkflowError(
          'WORKFLOW_CONFLICT',
          'The structured Clinical Document requires structured revision content',
        )
      }
      const encounter = transaction.fhir.read(input.context, 'Encounter', source.encounter_id)
      if ('document' in input.revision && structuredSource) {
        const afterReports = encounter.status === 'in-progress'
          && this.#context.requiresReportUpdate(input.context, input.compositionId, this.#context.visitInvestigations(input.context, source.case_id))
        const missing = missingRevisionFields(structuredSource, input.revision.document, afterReports)
        if (missing.length) throw new WorkflowError('WORKFLOW_CONFLICT', '请更新' + missing.join('、'))
        this.#assertClinicalHistoryComplete(input.context, source.encounter_id, input.revision.document)
      }
      const now = this.#context.virtualTime(input.context)
      const compositionId = uuidv7()
      const composition = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Composition',
        id: compositionId,
        status: 'amended',
        type: originalComposition.type,
        subject: originalComposition.subject ?? [{ reference: `Patient/${source.patient_id}` }],
        encounter: originalComposition.encounter ?? { reference: `Encounter/${source.encounter_id}` },
        date: now,
        author: [{ reference: `PractitionerRole/${input.context.practitionerRoleId}` }],
        title: revision.title,
        relatesTo: [{
          type: 'replaces',
          resourceReference: { reference: `Composition/${input.compositionId}` },
        }],
        section: revision.sections,
      })
      const bundleId = uuidv7()
      const bundle = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Bundle',
        id: bundleId,
        type: 'document',
        identifier: {
          system: clinicalDocumentBundleIdentifierSystem,
          value: bundleId,
        },
        timestamp: now,
        entry: this.#documentBundleEntries(input.context, transaction, composition, originalBundle.entry),
      })
      const provenanceId = uuidv7()
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: provenanceId,
        target: [
          { reference: `Composition/${compositionId}` },
          { reference: `Bundle/${bundleId}` },
        ],
        recorded: now,
        activity: { text: 'Clinical document revision' },
        reason: [{ concept: { text: input.reason } }],
        agent: provenanceAgents(input.context, 'Clinical document reviser', {
          draftingAgentActorIds: input.draftingAgentActorIds,
        }),
        entity: [{
          role: 'revision',
          what: { reference: `Composition/${input.compositionId}` },
        }],
      })
      const documentId = uuidv7()
      const revisionNumber = this.#context.documents.countDocumentRevisionChain(
        input.context,
        source.document_id,
      ) + 1
      this.#context.documents.insertSignedClinicalDocumentRevision(input.context, {
        originSnapshotJson: 'document' in input.revision
          ? signedOriginSnapshot(input.revision.document, input.context.actorId, now, input.originSnapshot,
            this.structuredClinicalDocuments(input.context, source.case_id).find(doc => doc.documentId === source.document_id))
          : undefined,
        documentId,
        sourceDocumentId: source.document_id,
        compositionId,
        bundleId,
        provenanceId,
        signedBy: input.context.actorId,
        signedAt: now,
      })
      const draftEffects: Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }> = []
      if (
        'document' in input.revision
        && source.case_status !== 'completed'
        && encounter.status === 'in-progress'
      ) {
        const currentDraft = this.#context.documents.findStructuredDocumentDraft(input.context, source.case_id)
        const nextDraftVersion = (currentDraft?.version ?? 0) + 1
        this.#context.documents.upsertStructuredDocumentDraft(input.context, {
          caseId: source.case_id,
          version: nextDraftVersion,
          contentJson: JSON.stringify(input.revision.document),
          updatedBy: input.context.actorId,
          updatedAt: now,
        })
        draftEffects.push({
          kind: currentDraft === undefined ? 'created' : 'updated',
          reference: `ClinicalDocumentDraft/${source.case_id}`,
          versionId: String(nextDraftVersion),
        })
      }
      return {
        data: {
          bundleId,
          compositionId,
          compositionVersion: composition.meta?.versionId ?? '1',
          documentId,
          provenanceId,
          revisionNumber,
          revisionOfCompositionId: input.compositionId,
        },
        effects: [
          ...[composition, bundle, provenance].map(resource => ({
            kind: 'created' as const,
            reference: `${resource.resourceType}/${resource.id}`,
            versionId: resource.meta?.versionId ?? '1',
          })),
          ...draftEffects,
        ],
      }
    })
  }

  saveFirstVisitDraft(input: {
    context: ActorContext
    draft: {
      assessment: string
      expectedDraftVersion: number
      historyOfPresentIllness: string
    }
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: firstVisitDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, ...input.draft },
      operation: 'encounter.save-first-visit-draft',
    }, () => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      if (outpatientCase.status !== 'first-visit') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not in the first visit')
      }
      this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const current = this.#context.documents.findLegacyClinicalDraft(
        input.context,
        outpatientCase.case_id,
        'first-visit',
      )
      const currentVersion = current?.version ?? 0
      if (currentVersion !== input.draft.expectedDraftVersion) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The first-visit draft version is stale')
      }
      const version = currentVersion + 1
      const now = this.#context.virtualTime(input.context)
      this.#context.documents.upsertLegacyClinicalDraft(input.context, {
        caseId: outpatientCase.case_id,
        draftKind: 'first-visit',
        version,
        contentJson: JSON.stringify({
          assessment: input.draft.assessment,
          historyOfPresentIllness: input.draft.historyOfPresentIllness,
        }),
        updatedBy: input.context.actorId,
        updatedAt: now,
      })
      return {
        data: { draftVersion: version },
        effects: [{
          kind: current === undefined ? 'created' as const : 'updated' as const,
          reference: `ClinicalDraft/${outpatientCase.case_id}.first-visit`,
          versionId: String(version),
        }],
      }
    })
  }

  confirmClinicalVisitKind(input: {
    context: ActorContext
    encounterId: string
    request: z.infer<typeof confirmClinicalVisitKindRequestSchema>
    idempotencyKey: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        if (input.context.agentGrantId !== undefined) {
          throw new WorkflowError('ROLE_NOT_ALLOWED', 'Clinical visit classification requires the responsible doctor')
        }
        const clinicalCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, clinicalCase.case_id)
      },
      context: input.context,
      operation: 'clinical-document.confirm-visit-kind',
      dataSchema: confirmClinicalVisitKindResponseSchema.shape.data,
      expectedVersions: input.request.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, ...input.request.input },
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      if (input.context.agentGrantId !== undefined) {
        throw new WorkflowError('ROLE_NOT_ALLOWED', 'Clinical visit classification requires the responsible doctor')
      }
      const clinicalCase = this.#context.caseByEncounter(input.context, input.encounterId)
      this.#context.assertCaseResponsibility(input.context, clinicalCase.case_id)
      this.#context.assertExpectedVersions(input.request.expectedVersions, [`Encounter/${input.encounterId}`])
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress' || this.hasSignedRoot(input.context, clinicalCase.case_id)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'Clinical visit classification can only be confirmed before the first signature')
      }
      const otherTypes = clinicalVisitTypes(encounter).flatMap(type => {
        const coding = type.coding?.filter(item => item.system !== clinicalVisitKindSystem)
        return coding?.length ? [{ ...type, coding }] : type.coding === undefined ? [type] : []
      })
      const updated = transaction.fhir.update(input.context, {
        ...encounter,
        type: [...otherTypes, { coding: [{ system: clinicalVisitKindSystem, code: input.request.input.visitKind }] }],
      }, input.request.expectedVersions[`Encounter/${input.encounterId}`]!)
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: uuidv7(),
        target: [{
          reference: `Encounter/${input.encounterId}`,
          extension: [{
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/provenance-target-version',
            valueString: updated.meta!.versionId,
          }],
        }],
        recorded: this.#context.virtualTime(input.context),
        activity: { text: 'Clinical visit classification confirmed' },
        reason: [{ concept: { text: input.request.input.reason } }],
        agent: provenanceAgents(input.context, 'Clinical visit classification confirmer'),
      })
      this.#context.documents.consumeOpenStructuredSignPreviewsForCase(
        input.context,
        clinicalCase.case_id,
        this.#context.now().toISOString(),
      )
      return {
        data: { caseId: clinicalCase.case_id, encounterId: input.encounterId, encounterVersion: updated.meta!.versionId! },
        effects: [
          { kind: 'updated' as const, reference: `Encounter/${input.encounterId}`, versionId: updated.meta!.versionId! },
          { kind: 'created' as const, reference: `Provenance/${provenance.id}`, versionId: '1' },
        ],
      }
    })
  }

  saveClinicalDocumentDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    document: ClinicalDocumentContent
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    agentGenerated?: boolean
    agentFacts?: z.infer<typeof clinicalDocumentAgentFactSchema>[]
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: clinicalDocumentDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        document: input.document,
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.agentGenerated === undefined ? {} : { agentGenerated: input.agentGenerated }),
        ...(input.agentFacts === undefined ? {} : { agentFacts: input.agentFacts }),
      },
      operation: 'clinical-document.save-draft',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      this.#context.assertLegacyDraftWritable(
        input.context,
        outpatientCase.case_id,
        'clinical-note',
        'encounter.clinical-document.draft.set',
        input.bypassChangesetOwnershipGuard,
      )
      this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      if (outpatientCase.status === 'completed' || encounter.status !== 'in-progress') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document is not editable')
      }
      const current = this.#context.documents.findStructuredDocumentDraft(input.context, outpatientCase.case_id)
      const currentVersion = current?.version ?? 0
      if (currentVersion !== input.expectedDraftVersion) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document draft version has changed')
      }
      const draftVersion = currentVersion + 1
      const now = this.#context.virtualTime(input.context)
      this.#context.documents.upsertStructuredDocumentDraft(input.context, {
        caseId: outpatientCase.case_id,
        version: draftVersion,
        contentJson: JSON.stringify(input.document),
        updatedBy: input.context.actorId,
        updatedAt: now,
      })
      return {
        data: { caseId: outpatientCase.case_id, draftVersion },
        effects: [{
          kind: current === undefined ? 'created' : 'updated',
          reference: `ClinicalDocumentDraft/${outpatientCase.case_id}`,
          versionId: String(draftVersion),
        }],
      }
    })
  }

  #assertNoConsultationForLegacySigning(context: ActorContext, caseId: string): void {
    if (this.#context.consultationState(context, caseId) !== undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'Use structured clinical document signing to review the Consultation')
    }
  }

  cancelStructuredClinicalDocumentSign(input: {
    context: ActorContext
    encounterId: string
    previewId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      operation: 'clinical-document.cancel-sign',
      dataSchema: cancelClinicalDocumentSignResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, previewId: input.previewId },
    }, () => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const preview = this.#context.documents.findStructuredSignPreviewStatus(input.context, input.previewId)
      if (
        preview?.case_id !== outpatientCase.case_id
        || preview.consumed_at !== null
        || this.hasSignedRoot(input.context, outpatientCase.case_id)
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The signing preparation is no longer available')
      }
      this.#context.documents.consumeStructuredSignPreview(
        input.context,
        input.previewId,
        this.#context.now().toISOString(),
      )
      return {
        data: { previewId: input.previewId },
        effects: [{
          kind: 'updated' as const,
          reference: `ClinicalDocumentSignPreview/${input.previewId}`,
          versionId: '2',
        }],
      }
    })
  }

  #consultationSignSnapshot(context: ActorContext, caseId: string, encounterId: string) {
    return {
      consultationVersion: this.#context.consultationState(context, caseId)?.version ?? 0,
      sourceCount: 0,
      historyContext: this.#clinicalHistoryContext(context, encounterId).fingerprint,
    }
  }

  previewStructuredClinicalDocumentSign(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: clinicalDocumentSignPreviewResponseSchema.shape.data.extend({
        consultationReview: z.object({
          consultationVersion: z.number().int().nonnegative(),
          remainingCount: z.number().int().nonnegative(),
          sourceCount: z.number().int().nonnegative().optional(),
          failedCount: z.number().int().nonnegative(),
          paused: z.boolean(),
          conflictCount: z.number().int().nonnegative(),
          unreviewedCount: z.number().int().nonnegative(),
        }).strict().nullable().optional(),
      }).transform(({ consultationReview: _consultationReview, ...data }) => data),
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
      },
      operation: 'clinical-document.preview-sign',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      if (outpatientCase.status === 'completed' || encounter.status !== 'in-progress') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document is not available for signing')
      }
      if (this.hasSignedRoot(input.context, outpatientCase.case_id)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document is already signed')
      }
      const draft = this.#context.documents.findStructuredDocumentDraft(input.context, outpatientCase.case_id)
      if (draft?.version !== input.expectedDraftVersion) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document draft version has changed')
      }
      const document = clinicalDocumentContentSchema.parse(JSON.parse(draft.content_json))
      this.#assertClinicalHistoryComplete(input.context, input.encounterId, document)
      const previewId = uuidv7()
      const commitToken = `${previewId}.${this.#context.hashToken(`clinical-document-sign:${previewId}`)}`
      const expiresAt = new Date(this.#context.now().getTime() + 5 * 60_000).toISOString()
      const encounterVersion = z.string().parse(input.expectedVersions[`Encounter/${input.encounterId}`])
      this.#context.documents.consumeOpenStructuredSignPreviewsForCase(
        input.context,
        outpatientCase.case_id,
        this.#context.now().toISOString(),
      )
      this.#context.documents.insertStructuredSignPreview(input.context, {
        previewId,
        caseId: outpatientCase.case_id,
        draftVersion: draft.version,
        summaryJson: JSON.stringify(document),
        tokenHash: this.#context.hashToken(commitToken),
        expiresAt,
        encounterVersion,
        actorContextHash: this.#context.actorContextHash(input.context),
        consultationReviewJson: JSON.stringify(
          this.#consultationSignSnapshot(input.context, outpatientCase.case_id, input.encounterId),
        ),
      })
      return {
        data: {
          commitToken,
          document: { content: document, version: draft.version },
          expiresAt,
          previewId,
        },
        effects: [{
          kind: 'created',
          reference: `ClinicalDocumentSignPreview/${previewId}`,
          versionId: '1',
        }],
      }
    })
  }

  signStructuredClinicalDocument(input: {
    commitToken: string
    context: ActorContext
    originSnapshot?: ClinicalDocumentOriginSnapshot | undefined
    draftingAgentActorIds?: readonly string[] | undefined
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: clinicalDocumentSignResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        commitToken: input.commitToken,
        encounterId: input.encounterId,
        previewId: input.previewId,
      },
      operation: 'clinical-document.sign',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      if (outpatientCase.status === 'completed' || encounter.status !== 'in-progress') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document is not available for signing')
      }
      const preview = this.#context.documents.findStructuredSignPreview(input.context, input.previewId)
      if (
        preview === undefined
        || preview.case_id !== outpatientCase.case_id
        || preview.consumed_at !== null
        || preview.token_hash !== this.#context.hashToken(input.commitToken)
        || Date.parse(preview.expires_at) <= this.#context.now().getTime()
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document signing preview is unavailable')
      }
      if (
        preview.encounter_version !== input.expectedVersions[`Encounter/${input.encounterId}`]
        || preview.actor_context_hash !== this.#context.actorContextHash(input.context)
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document signing preview context has changed')
      }
      const draft = this.#context.documents.findStructuredDocumentDraft(input.context, outpatientCase.case_id)
      if (draft?.version !== preview.draft_version) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document draft version has changed')
      }
      const document = clinicalDocumentContentSchema.parse(JSON.parse(draft.content_json))
      const previewDocument = clinicalDocumentContentSchema.parse(JSON.parse(preview.summary_json))
      this.#assertClinicalHistoryComplete(input.context, input.encounterId, document)
      const preparedSnapshot = preview.consultation_review_json === null
        ? null
        : z.object({
            consultationVersion: z.number().int().nonnegative(),
            sourceCount: z.number().int().nonnegative().default(0),
            historyContext: z.string().optional(),
          }).parse(JSON.parse(preview.consultation_review_json))
      if (
        JSON.stringify(preparedSnapshot)
        !== JSON.stringify(this.#consultationSignSnapshot(input.context, outpatientCase.case_id, input.encounterId))
      ) {
        throw new WorkflowError(
          'WORKFLOW_CONFLICT',
          'Consultation or clinical history context snapshot changed; cancel preparation and create a fresh preview',
        )
      }
      if (JSON.stringify(previewDocument) !== JSON.stringify(document)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document draft version has changed')
      }
      if (this.hasSignedRoot(input.context, outpatientCase.case_id)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Clinical Document is already signed')
      }
      const now = this.#context.virtualTime(input.context)
      const compositionId = uuidv7()
      const composition = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Composition',
        id: compositionId,
        status: 'final',
        type: { text: 'Synthetic outpatient structured clinical document' },
        subject: [{ reference: `Patient/${outpatientCase.patient_id}` }],
        encounter: { reference: `Encounter/${input.encounterId}` },
        date: now,
        author: [{ reference: `PractitionerRole/${input.context.practitionerRoleId}` }],
        title: '门诊结构化病历',
        section: structuredClinicalDocumentSections(document),
      })
      const bundleId = uuidv7()
      const bundle = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Bundle',
        id: bundleId,
        type: 'document',
        identifier: {
          system: clinicalDocumentBundleIdentifierSystem,
          value: bundleId,
        },
        timestamp: now,
        entry: this.#documentBundleEntries(input.context, transaction, composition),
      })
      const provenanceId = uuidv7()
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: provenanceId,
        target: [
          { reference: `Composition/${compositionId}` },
          { reference: `Bundle/${bundleId}` },
        ],
        recorded: now,
        activity: { text: 'Structured Clinical Document signing' },
        agent: provenanceAgents(input.context, 'Author and signer', {
          draftingAgentActorIds: input.draftingAgentActorIds,
        }),
      })
      const documentId = uuidv7()
      this.#context.documents.insertSignedClinicalDocument(input.context, {
        originSnapshotJson: signedOriginSnapshot(document, input.context.actorId, now, input.originSnapshot),
        documentId,
        caseId: outpatientCase.case_id,
        compositionId,
        bundleId,
        provenanceId,
        signedBy: input.context.actorId,
        signedAt: now,
      })
      this.#context.documents.consumeStructuredSignPreview(input.context, input.previewId, now)
      return {
        data: {
          bundleId,
          compositionId,
          compositionVersion: composition.meta?.versionId ?? '1',
          documentId,
          provenanceId,
          revisionNumber: 1 as const,
        },
        effects: [composition, bundle, provenance].map(resource => ({
          kind: 'created' as const,
          reference: `${resource.resourceType}/${resource.id}`,
          versionId: resource.meta?.versionId ?? '1',
        })),
      }
    })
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
      hasConfirmedPrimaryDiagnosis: confirmedDiagnosis?.entries.some(entry => entry.role === 'primary') === true,
    }
  }

  executeChangesetClinicalNoteGroup(input: {
    readonly originSnapshot: ClinicalDocumentOriginSnapshot
    readonly context: ActorContext
    readonly caseId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
    readonly onBeforeStep?: ((step: 'draft' | 'preview' | 'sign' | 'revise') => void) | undefined
  }): OutpatientChangesetExecutionResult {
    const baseline = this.readOutpatientSignBaseline(input.context, input.caseId)
    const parsedPayload = clinicalNoteGroupPayloadSchema.parse(input.payload)
    const encounterRef = `Encounter/${baseline.encounterId}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', `Expected versions must include ${encounterRef}`)
    }
    const measurementsSummary = (parsedPayload.physicalExamMeasurements ?? [])
      .map(item => `${item.label ?? item.code} ${item.value}${item.unit}`)
      .join('，')
    const physicalExaminationText = parsedPayload.physicalExamination?.trim().length
      ? parsedPayload.physicalExamination
      : measurementsSummary.length > 0
        ? measurementsSummary
        : undefined

    const latestSigned = this.structuredClinicalDocuments(input.context, baseline.caseId).at(-1)
    const baseContent = latestSigned?.content
    const assembledRaw = {
      disposition: '', followUp: '',
      ...(baseContent === undefined ? {} : baseContent),
      ...(parsedPayload.chiefComplaint !== undefined ? { chiefComplaint: parsedPayload.chiefComplaint } : {}),
      ...(parsedPayload.presentIllness !== undefined ? { historyOfPresentIllness: parsedPayload.presentIllness } : {}),
      ...(parsedPayload.pastHistory !== undefined ? { priorMedicalHistory: parsedPayload.pastHistory } : {}),
      ...(parsedPayload.allergyHistory !== undefined ? { allergyHistory: parsedPayload.allergyHistory } : {}),
      ...(parsedPayload.familyHistory !== undefined ? { familyHistory: parsedPayload.familyHistory } : {}),
      ...(parsedPayload.menstrualHistory !== undefined ? { menstrualHistory: parsedPayload.menstrualHistory } : {}),
      ...(parsedPayload.obstetricHistory !== undefined ? { obstetricHistory: parsedPayload.obstetricHistory } : {}),
      ...(physicalExaminationText !== undefined ? { physicalExamination: physicalExaminationText } : {}),
      ...(parsedPayload.auxiliaryExamination !== undefined ? { auxiliaryExamination: parsedPayload.auxiliaryExamination } : {}),
      ...(parsedPayload.assessment !== undefined ? { assessment: parsedPayload.assessment } : {}),
      ...(parsedPayload.disposition !== undefined ? { disposition: parsedPayload.disposition } : {}),
      ...(parsedPayload.followUp !== undefined ? { followUp: parsedPayload.followUp } : {}),
    }
    const validatedDoc = clinicalDocumentContentSchema.safeParse(assembledRaw)
    if (!validatedDoc.success) {
      const labels: Record<keyof ClinicalDocumentContent, string> = {
        chiefComplaint: '主诉', historyOfPresentIllness: '现病史', priorMedicalHistory: '既往史',
        familyHistory: '家族史', allergyHistory: '过敏史', menstrualHistory: '月经史', obstetricHistory: '孕产史',
        physicalExamination: '体格检查', auxiliaryExamination: '辅助检查', assessment: '评估',
        disposition: '处置', followUp: '随访',
      }
      const fields = validatedDoc.error.issues.map(issue => labels[issue.path[0] as keyof ClinicalDocumentContent] ?? '病历内容')
      throw new WorkflowError('WORKFLOW_CONFLICT', `请核对并补全${[...new Set(fields)].join('、')}`)
    }
    const document = validatedDoc.data

    const expectedCompositionEntries = Object.entries(input.expectedVersions)
      .filter(([ref]) => ref.startsWith('Composition/'))
    if (latestSigned !== undefined) {
      const compositionRef = `Composition/${latestSigned.compositionId}`
      const compositionVersion = input.expectedVersions[compositionRef]
      if (compositionVersion === undefined) {
        const expectedEntry = expectedCompositionEntries[0]
        throw new ExpectedVersionConflictError(
          `已签署病历基线已变更（期望 ${expectedEntry === undefined ? 'none' : `${expectedEntry[0]}@${expectedEntry[1]}`}，当前 ${compositionRef}@${latestSigned.compositionVersion}），请重新预演后再签批`,
          {
            currentVersion: latestSigned.compositionVersion,
            expectedVersion: expectedEntry === undefined ? 'none' : `${expectedEntry[0]}@${expectedEntry[1]}`,
            reference: compositionRef,
          },
        )
      }
      input.onBeforeStep?.('revise')
      const revised = this.reviseClinicalDocument({
        originSnapshot: input.originSnapshot,
        compositionId: latestSigned.compositionId,
        context: input.context,
        draftingAgentActorIds: input.draftingAgentActorIds,
        expectedVersions: {
          [compositionRef]: compositionVersion,
          [encounterRef]: encounterVersion,
        },
        idempotencyKey: input.idempotencyKey,
        reason: '待签批变更修订签署',
        revision: { document },
      })
      return {
        catalogOperationId: 'clinical-document.revise',
        commandOperation: 'clinical-document.revise',
        data: revised.data as Record<string, unknown>,
        effects: revised.effects,
        warnings: revised.warnings,
        updatedVersions: {
          [`Composition/${revised.data.compositionId}`]: revised.data.compositionVersion,
        },
      }
    }
    if (expectedCompositionEntries.length > 0) {
      const [expectedRef, expectedVersion] = expectedCompositionEntries[0]!
      throw new ExpectedVersionConflictError(
        `已签署病历基线已变更（期望 ${expectedRef}@${expectedVersion}，当前无已签署病历），请重新预演后再签批`,
        {
          expectedVersion,
          reference: expectedRef,
        },
      )
    }

    const currentDraftVersion = this.#context.documents.findStructuredDocumentDraft(
      input.context,
      baseline.caseId,
    )?.version ?? 0
    input.onBeforeStep?.('draft')
    const draftResult = this.saveClinicalDocumentDraft({
      bypassChangesetOwnershipGuard: true,
      context: input.context,
      document,
      encounterId: baseline.encounterId,
      expectedDraftVersion: currentDraftVersion,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: `${input.idempotencyKey}:draft`,
    })
    input.onBeforeStep?.('preview')
    const previewResult = this.previewStructuredClinicalDocumentSign({
      context: input.context,
      encounterId: baseline.encounterId,
      expectedDraftVersion: draftResult.data.draftVersion,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: `${input.idempotencyKey}:preview`,
    })
    input.onBeforeStep?.('sign')
    const signResult = this.signStructuredClinicalDocument({
      originSnapshot: input.originSnapshot,
      commitToken: previewResult.data.commitToken,
      context: input.context,
      draftingAgentActorIds: input.draftingAgentActorIds,
      encounterId: baseline.encounterId,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: input.idempotencyKey,
      previewId: previewResult.data.previewId,
    })
    return {
      catalogOperationId: 'encounter.clinical-document.sign',
      commandOperation: 'clinical-document.sign',
      data: signResult.data as Record<string, unknown>,
      effects: [...draftResult.effects, ...previewResult.effects, ...signResult.effects],
      warnings: [...draftResult.warnings, ...previewResult.warnings, ...signResult.warnings],
      updatedVersions: {
        [`Composition/${signResult.data.compositionId}`]: signResult.data.compositionVersion,
      },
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

  #documentBundleEntries(
    context: ActorContext,
    transaction: CommandTransaction,
    composition: FhirResource,
    sourceEntries: unknown = [],
  ) {
    const parsedSourceEntries = z.array(documentBundleEntrySchema).safeParse(sourceEntries)
    const sourceResources = new Map((parsedSourceEntries.success ? parsedSourceEntries.data : []).map(entry => [
      `${entry.resource.resourceType}/${entry.resource.id}`,
      entry.resource,
    ]))
    const resources = [composition]
    const visited = new Set([`${composition.resourceType}/${composition.id}`])
    const pendingReferences = localFhirReferences(composition)
    for (let index = 0; index < pendingReferences.length; index += 1) {
      const reference = pendingReferences[index]
      if (reference === undefined || visited.has(reference)) continue
      const [resourceType, resourceId] = reference.split('/')
      if (resourceType === undefined || resourceId === undefined) continue
      const resource = sourceResources.get(reference)
        ?? transaction.fhir.read(context, resourceType, resourceId)
      visited.add(reference)
      resources.push(resource)
      pendingReferences.push(...localFhirReferences(resource))
    }
    return resources.map(resource => ({
      fullUrl: `${fhirCanonicalBase}/${resource.resourceType}/${resource.id}`,
      resource,
    }))
  }

  #clinicalHistoryContext(context: ActorContext, encounterId: string) {
    const clinicalCase = this.#context.caseByEncounter(context, encounterId)
    return this.#caseSources.readClinicalHistoryContext(
      context,
      clinicalCase.case_id,
      this.#context.fhir.read(context, 'Patient', clinicalCase.patient_id),
      this.#context.fhir.read(context, 'Encounter', encounterId),
    )
  }

  #assertClinicalHistoryComplete(context: ActorContext, encounterId: string, document: ClinicalDocumentContent) {
    if (this.#clinicalHistoryContext(context, encounterId).requirements.requiredFields.some(field => !(document[field] ?? '').trim())) {
      throw new WorkflowError('WORKFLOW_CONFLICT', '本次专科初诊签署病历前须填写月经史和孕产史。', undefined, 'CLINICAL_HISTORY_REQUIRED')
    }
  }

  structuredClinicalDocuments(context: ActorContext, caseId: string) {
    return this.clinicalDocuments(context, caseId, structuredClinicalDocumentFromComposition)
  }

  #hasReturnVisit(context: ActorContext, patientId: string, encounterId: string) {
    const ids = this.#context.cases.listPatientOutpatientEncounters(context, patientId)
      .map(row => row.encounter_id).filter(id => id !== encounterId)
    for (const visit of this.#context.fhir.readBatch(context, 'Encounter', ids).values()) {
      if (hasReturnOrigin(visit.extension, encounterId)) return true
    }
    return false
  }

  completedCaseClinicalDocuments(context: ActorContext, caseId: string) {
    const visit = this.#context.cases.findCaseById(context, caseId)
    const locked = visit && this.#hasReturnVisit(context, visit.patient_id, visit.encounter_id)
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
