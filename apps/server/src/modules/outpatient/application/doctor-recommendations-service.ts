import type { ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import {
  confirmDoctorPreparationResponseSchema,
  type ConfirmDoctorPreparationRequest,
  type DoctorPreparationItemResult,
  type DoctorRecommendationKind,
} from '@clinmesh/contracts/doctor-recommendations'
import type { PrescriptionConflictReason } from '@clinmesh/contracts/his'
import {
  CommandReceiptNotFoundError,
  type ActorContext,
  type CommandEffect,
} from '../../../kernel/index.ts'
import { ClinicalQualityError } from '../../cds/ports.ts'
import {
  canonicalJsonHash,
  resolveDoctorDiagnosisReference,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import {
  OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT,
  type OutpatientDiagnosisConfirmedPayload,
  type OutpatientInvestigationCatalogOfferings,
} from '../ports.ts'
import type { OutpatientConsultationService } from './outpatient-consultation-service.ts'
import type { OutpatientDiagnosisService } from './outpatient-diagnosis-service.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

export interface DoctorRecommendationsServiceOptions {
  readonly context: OutpatientWorkflowContext
  readonly consultation: OutpatientConsultationService
  readonly diagnoses: OutpatientDiagnosisService
  readonly contextStatus?: (context: ActorContext) => string
  readonly investigationCatalogs?: (
    context: ActorContext,
    caseId: string,
    kind: DoctorRecommendationKind,
  ) => Promise<OutpatientInvestigationCatalogOfferings>
}

function isBatchItemWorkflowFailure(
  error: unknown,
): error is { readonly code: string; readonly message: string; readonly reason?: string } {
  if (error instanceof ClinicalQualityError) return false
  if (error instanceof WorkflowError) {
    return error.code !== 'ROLE_NOT_ALLOWED'
  }
  if (!(error instanceof Error)) return false
  const candidate = error as Partial<{ code: unknown; status: unknown; reason: unknown }>
  return typeof candidate.code === 'string' && candidate.code !== 'ROLE_NOT_ALLOWED' && candidate.status === 409
}

/** Deterministic manual batch confirmation & receipt lookup for outpatient doctor orders/diagnoses/prescriptions. */
export class DoctorRecommendationsService {
  readonly #context: OutpatientWorkflowContext
  readonly #consultation: OutpatientConsultationService
  readonly #diagnoses: OutpatientDiagnosisService
  #contextStatus: ((context: ActorContext) => string) | undefined
  #investigationCatalogsResolver: DoctorRecommendationsServiceOptions['investigationCatalogs']

  constructor(options: DoctorRecommendationsServiceOptions) {
    this.#context = options.context
    this.#consultation = options.consultation
    this.#diagnoses = options.diagnoses
    this.#contextStatus = options.contextStatus
    this.#investigationCatalogsResolver = options.investigationCatalogs
  }

  attachContextStatus(contextStatus: (context: ActorContext) => string): void {
    this.#contextStatus = contextStatus
  }

  attachInvestigationCatalogs(
    resolver: NonNullable<DoctorRecommendationsServiceOptions['investigationCatalogs']>,
  ): void {
    this.#investigationCatalogsResolver = resolver
  }

  #authorize(context: ActorContext, caseId: string, inactiveReason?: PrescriptionConflictReason) {
    const status = this.#contextStatus !== undefined
      ? this.#contextStatus(context)
      : this.#context.externalContext.readWorkspaceContextStatus(context)
    if (status !== 'active') {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The original doctor authorization is no longer active')
    }
    return this.#consultation.doctorRecommendationCase(context, caseId, inactiveReason)
  }

  async #resolveInitialOfferings(
    context: ActorContext,
    caseId: string,
    kind: DoctorRecommendationKind,
  ): Promise<OutpatientInvestigationCatalogOfferings> {
    if (this.#investigationCatalogsResolver !== undefined) {
      return this.#investigationCatalogsResolver(context, caseId, kind)
    }
    if (kind === 'imaging') {
      return { imaging: await this.#context.diagnostics.imagingServiceCatalog(context) }
    }
    if (kind === 'pathology') {
      return { pathology: await this.#context.diagnostics.pathologyServiceCatalog(context, caseId) }
    }
    return {}
  }

  #investigationCatalogs(
    context: ActorContext,
    caseId: string,
    kind: 'laboratory' | 'imaging' | 'pathology',
    offerings: OutpatientInvestigationCatalogOfferings,
  ): OutpatientInvestigationCatalogOfferings {
    if (kind === 'laboratory') {
      const laboratory = this.#context.diagnostics.caseLaboratoryCatalog(context, caseId, { page: 1, pageSize: 50 })
      for (let page = 2; (page - 1) * laboratory.pageSize < laboratory.total; page += 1) {
        laboratory.items.push(
          ...this.#context.diagnostics.caseLaboratoryCatalog(context, caseId, { page, pageSize: laboratory.pageSize }).items,
        )
      }
      return { laboratory }
    }
    if (kind === 'imaging') {
      return {
        imaging: this.#context.diagnostics.imagingServiceCatalogWithReadyCodes(
          context,
          new Set(offerings.imaging?.items.filter(item => item.available).map(item => item.service.examCode)),
        ),
      }
    }
    return {
      pathology: this.#context.diagnostics.pathologyServiceCatalogWithOffering(
        context,
        new Set(offerings.pathology?.items.filter(item => item.available).map(item => item.service.examCode)),
        new Map(offerings.pathology?.items.map(item => [item.service.examCode, item.sourceProcedures])),
      ),
    }
  }

  confirmationReceipt(context: ActorContext, caseId: string, kind: DoctorRecommendationKind, idempotencyKey: string) {
    if (
      context.roleCode !== 'outpatient-doctor'
      || this.#context.externalContext.readWorkspaceContextStatus(context) !== 'active'
    ) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The original doctor authorization is no longer active')
    }
    const receipt = this.#context.commands.readReceipt(context, 'doctor.recommendations.confirm', idempotencyKey)
    const response = confirmDoctorPreparationResponseSchema.safeParse(receipt.response)
    if (
      receipt.status !== 'completed'
      || !response.success
      || response.data.data.caseId !== caseId
      || response.data.data.kind !== kind
    ) {
      throw new CommandReceiptNotFoundError('The confirmation receipt was not found for this case and category')
    }
    return response.data
  }

  async confirm(
    context: ActorContext,
    caseId: string,
    kind: DoctorRecommendationKind,
    request: ConfirmDoctorPreparationRequest,
    idempotencyKey: string,
  ) {
    const inactiveReason = kind === 'prescription' ? 'PRESCRIPTION_ENCOUNTER_NOT_ACTIVE' : undefined
    this.#authorize(context, caseId, inactiveReason)
    const offerings = kind === 'imaging' || kind === 'pathology'
      ? await this.#resolveInitialOfferings(context, caseId, kind)
      : {}
    let diagnosisConfirmedPayload: OutpatientDiagnosisConfirmedPayload | undefined
    const response = this.#context.commands.execute({
      context,
      operation: 'doctor.recommendations.confirm',
      contextRequirement: 'current',
      expectedVersions: request.expectedVersions,
      idempotencyKey,
      input: { caseId, kind, ...request.input },
      dataSchema: confirmDoctorPreparationResponseSchema.shape.data,
      authorize: () => { this.#authorize(context, caseId, inactiveReason) },
    }, transaction => {
      const detail = this.#authorize(context, caseId, inactiveReason)
      const reference = `Encounter/${detail.encounter.id}`
      if (
        detail.encounter.versionId === undefined
        || Object.keys(request.expectedVersions).length !== 1
        || request.expectedVersions[reference] !== detail.encounter.versionId
      ) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The current active Encounter version is required')
      }
      const selections = request.input.selections
      if (selections.some(selection => selection.source !== 'manual')) {
        throw new WorkflowError(
          'WORKFLOW_CONFLICT',
          'Background recommendation confirmation is disabled; confirm explicit manual selections instead',
        )
      }
      for (const selection of selections) {
        if (selection.kind !== kind) throw new WorkflowError('WORKFLOW_CONFLICT', 'Select a single recommendation kind')
      }
      const currentCatalogs = kind === 'laboratory' || kind === 'imaging' || kind === 'pathology'
        ? this.#investigationCatalogs(context, caseId, kind, offerings)
        : {}
      const validateService = (selection: typeof selections[number]) => {
        if (selection.kind === 'laboratory' || selection.kind === 'imaging' || selection.kind === 'pathology') {
          const service = selection.kind === 'laboratory'
            ? currentCatalogs.laboratory?.items.find(item => item.id === selection.catalogItemId)
              ?? this.#consultation.clinicalCatalog(context).laboratory.find(item => item.id === selection.catalogItemId)
            : selection.kind === 'imaging'
              ? currentCatalogs.imaging?.items.find(item => item.service.id === selection.serviceId)?.service
              : currentCatalogs.pathology?.items.find(item => item.service.id === selection.serviceId)?.service
          if (
            service === undefined
            || selection.reviewedService.outpatientBilling === null
            || canonicalJsonHash(selection.reviewedService) !== canonicalJsonHash({
              id: service.id,
              version: service.version,
              outpatientBilling: service.outpatientBilling ?? null,
            })
          ) {
            throw new WorkflowError('CATALOG_CONFLICT', '服务版本或门诊价格已变化，请重新审阅项目和价格后再开具')
          }
        }
      }
      const base = { context, encounterId: detail.encounter.id, expectedVersions: request.expectedVersions, idempotencyKey }
      let draftVersion = request.input.expectedDraftVersion
      const effects: CommandEffect[] = []
      const recordIds: string[] = []
      const results: DoctorPreparationItemResult[] = []
      let clinicalQuality: ClinicalQualityReceipt | undefined
      let encounterVersion = detail.encounter.versionId
      if (kind === 'diagnosis') {
        const localDiagnoses = this.#consultation.clinicalCatalog(context).diagnoses
        const entries = selections.flatMap(selection => {
          if (selection.kind !== 'diagnosis') return []
          const referenceConceptRecord = this.#context.catalog.diagnosisReferenceById(context, selection.catalogItemId)
          const referenceConcept = resolveDoctorDiagnosisReference(selection.catalogItemId, {
            local: localDiagnoses,
            reference: referenceConceptRecord === undefined ? [] : [referenceConceptRecord],
          })
          if (
            referenceConcept === undefined
            || (
              selection.referenceConcept !== undefined
              && canonicalJsonHash(selection.referenceConcept) !== canonicalJsonHash(referenceConcept)
            )
          ) {
            throw new WorkflowError(
              'CATALOG_CONFLICT',
              'The selected diagnosis coding snapshot does not match the current verified clinical identity',
            )
          }
          return [{
            catalogItemId: selection.catalogItemId,
            role: selection.role,
            verificationStatus: selection.verificationStatus,
            referenceConcept,
            ...(selection.note === undefined ? {} : { note: selection.note }),
          }]
        })
        const saved = this.#diagnoses.applySaveDiagnosisDraft(transaction, { ...base, expectedDraftVersion: draftVersion, entries })
        const confirmed = this.#diagnoses.applyConfirmDiagnosis(transaction, { ...base, expectedDraftVersion: saved.data.draftVersion })
        draftVersion = confirmed.data.diagnosisVersion
        encounterVersion = confirmed.data.encounterVersion
        recordIds.push(confirmed.data.confirmation.id)
        effects.push(...confirmed.effects)
        diagnosisConfirmedPayload = confirmed.eventPayload
      } else if (kind === 'prescription') {
        this.#context.assertOutpatientOrderPrerequisites(context, caseId)
        const items = selections.flatMap(selection => (selection.kind !== 'prescription' ? [] : [{
          catalogItemId: selection.catalogItemId,
          doseText: selection.doseText,
          frequencyCode: selection.frequencyCode,
          routeCode: selection.routeCode,
          courseDays: selection.courseDays,
          quantity: selection.quantity,
          ...(selection.instructions === undefined ? {} : { instructions: selection.instructions }),
        }]))
        const saved = this.#context.pharmacy.applySavePrescriptionDraft(transaction, { ...base, expectedDraftVersion: draftVersion, items })
        const issued = this.#context.pharmacy.applyIssuePrescription(transaction, {
          ...base,
          expectedDraftVersion: saved.data.draftVersion,
          clinicalOverride: request.input.clinicalOverride,
          operation: 'doctor.recommendations.confirm',
        })
        draftVersion = issued.data.draftVersion
        recordIds.push(issued.data.prescription.id)
        effects.push(...issued.effects)
        clinicalQuality = issued.clinicalQuality
      } else {
        const currentDraft = kind === 'laboratory'
          ? detail.laboratoryRequests?.draft
          : kind === 'imaging'
            ? detail.imagingRequests?.draft
            : detail.pathologyRequests?.draft
        const currentVersion = (
          kind === 'laboratory'
            ? detail.laboratoryRequests
            : kind === 'imaging'
              ? detail.imagingRequests
              : detail.pathologyRequests
        )?.draftVersion ?? 0
        if (currentVersion !== draftVersion) {
          throw new WorkflowError('WORKFLOW_CONFLICT', 'The investigation draft version has changed')
        }
        if (currentDraft !== undefined && request.input.resolveExistingDraft !== true) {
          throw new WorkflowError(
            'WORKFLOW_CONFLICT',
            'An existing investigation draft needs explicit resolution before confirming prepared items',
          )
        }
        this.#context.assertOutpatientOrderPrerequisites(context, caseId, true)
        const mergeClinicalQuality = (next: ClinicalQualityReceipt | undefined) => {
          if (next === undefined) return
          if (clinicalQuality === undefined) {
            clinicalQuality = next
            return
          }
          const seen = new Set<string>()
          const alerts: ClinicalQualityReceipt['alerts'] = []
          for (const alert of [...clinicalQuality.alerts, ...next.alerts]) {
            const key = `${alert.code}|${alert.catalogItemId ?? ''}|${alert.ruleId ?? ''}`
            if (seen.has(key)) continue
            seen.add(key)
            alerts.push(alert)
          }
          clinicalQuality = { ...next, alerts }
        }
        let resolvedDraft = currentDraft === undefined
        for (const [selectionIndex, selection] of selections.entries()) {
          const previousVersion = draftVersion
          const previousEffects = effects.length
          const previousRecords = recordIds.length
          const previousQuality = clinicalQuality
          try {
            this.#context.externalContext.runWithSavepoint('doctor_preparation_item', () => {
              validateService(selection)
              if (!resolvedDraft) {
                const deleteInput = { ...base, expectedDraftVersion: draftVersion }
                const deleted = kind === 'laboratory'
                  ? this.#context.diagnostics.applyDeleteLaboratoryRequestDraft(transaction, deleteInput)
                  : kind === 'imaging'
                    ? this.#context.diagnostics.applyDeleteImagingDraft(transaction, deleteInput)
                    : this.#context.diagnostics.applyDeletePathologyDraft(transaction, deleteInput)
                draftVersion = deleted.data.draftVersion
                effects.push(...deleted.effects)
              }
              if (selection.kind === 'laboratory') {
                const saved = this.#context.diagnostics.applySaveLaboratoryRequestDraft(transaction, {
                  ...base,
                  expectedDraftVersion: draftVersion,
                  catalogItemId: selection.catalogItemId,
                  indicationCode: selection.indicationCode,
                })
                const issued = this.#context.diagnostics.applyIssueLaboratoryRequest(transaction, {
                  ...base,
                  expectedDraftVersion: saved.data.draftVersion,
                  clinicalOverride: request.input.clinicalOverride,
                })
                draftVersion = issued.data.draftVersion
                recordIds.push(issued.data.request.id)
                effects.push(...issued.effects)
                mergeClinicalQuality(issued.clinicalQuality)
              } else if (selection.kind === 'imaging') {
                const saved = this.#context.diagnostics.applySaveImagingDraft(transaction, {
                  ...base,
                  expectedDraftVersion: draftVersion,
                  serviceId: selection.serviceId,
                  indication: selection.indication,
                })
                const issued = this.#context.diagnostics.applyIssueImagingRequest(transaction, {
                  ...base,
                  expectedDraftVersion: saved.data.draftVersion,
                  clinicalOverride: request.input.clinicalOverride,
                  readyExamCodes: new Set(offerings.imaging?.items.filter(item => item.available).map(item => item.service.examCode)),
                })
                draftVersion = issued.data.draftVersion
                recordIds.push(issued.data.request.id)
                effects.push(...issued.effects)
                mergeClinicalQuality(issued.clinicalQuality)
              } else if (selection.kind === 'pathology') {
                const sourceProcedures = new Map(
                  offerings.pathology?.items.map(item => [item.service.examCode, item.sourceProcedures]),
                )
                const saved = this.#context.diagnostics.applySavePathologyDraft(transaction, {
                  ...base,
                  expectedDraftVersion: draftVersion,
                  serviceId: selection.serviceId,
                  sourceProcedureReference: selection.sourceProcedureReference,
                  purpose: selection.purpose,
                  sourceProcedures,
                })
                const issued = this.#context.diagnostics.applyIssuePathologyRequest(transaction, {
                  ...base,
                  expectedDraftVersion: saved.data.draftVersion,
                  clinicalOverride: request.input.clinicalOverride,
                  readyExamCodes: new Set(offerings.pathology?.items.filter(item => item.available).map(item => item.service.examCode)),
                  sourceProcedures,
                })
                draftVersion = issued.data.draftVersion
                recordIds.push(issued.data.request.id)
                effects.push(...issued.effects)
                mergeClinicalQuality(issued.clinicalQuality)
              }
            })
            resolvedDraft = true
            results.push({ selectionIndex, status: 'succeeded', recordId: recordIds.at(-1)! })
          } catch (error) {
            draftVersion = previousVersion
            effects.length = previousEffects
            recordIds.length = previousRecords
            clinicalQuality = previousQuality
            if (!isBatchItemWorkflowFailure(error)) throw error
            results.push({
              selectionIndex,
              status: 'failed',
              code: error.code,
              message: error.message,
              ...(error.reason === undefined ? {} : { reason: error.reason }),
            })
          }
        }
      }
      return {
        data: {
          caseId,
          kind,
          draftVersion,
          encounterVersion,
          recordIds,
          ...(results.length === 0 ? {} : { results }),
        },
        effects,
        ...(clinicalQuality === undefined ? {} : { clinicalQuality }),
      }
    })
    if (diagnosisConfirmedPayload !== undefined) {
      this.#context.events.publish(OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT, diagnosisConfirmedPayload, context)
    }
    return response
  }
}
