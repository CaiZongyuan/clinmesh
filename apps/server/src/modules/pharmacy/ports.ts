import type { ClinicalOverrideInput, ClinicalQualityCheck, ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import type { EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import type { PackSourceSummary } from '@clinmesh/contracts/guideline-topics'
import type { DoctorRecommendationMedicationCatalogItem } from './domain/pharmacy-helpers.ts'
import type {
  ApiConflict,
  ClinicalCatalog,
  DiagnosisConfirmation,
  PrescriptionCategory,
  PrescriptionConflictReason,
  PrescriptionDraftItem,
  confirmNoMedicationResponseSchema,
  dispenseResponseSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  issuePrescriptionResponseSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  returnPrescriptionResponseSchema,
  withdrawNoMedicationResponseSchema,
  withdrawPrescriptionResponseSchema,
} from '@clinmesh/contracts/his'
import type {
  InpatientCatalogCandidate,
  inpatientChargesResponseSchema,
  inpatientChargesSchema,
  inpatientDiagnosisSchema,
  inpatientFullCatalogSchema,
  inpatientFullClinicalResponseSchema,
  inpatientFullClinicalSchema,
  inpatientOrderReturnResponseSchema,
  inpatientOrderIssueInputSchema,
  inpatientPharmacyListSchema,
  inpatientPharmacyResponseSchema,
  inpatientPharmacySchema,
} from '@clinmesh/contracts/inpatient-clinical'
import type { InpatientSurgeryAutoStopOrderPreview, PreopOrderPolicy } from '@clinmesh/contracts/inpatient-surgery'
import type { medicationFrequencySchema, MedicationRoute } from '@clinmesh/contracts/medication-safety'
import type {
  OrderSetDraftBundle,
  OrderSetScope,
  OrderSetTemplateId,
  OrderSetTemplateList,
} from '@clinmesh/contracts/order-set-templates'
import type { ReferenceMedicationCatalogItem } from '@clinmesh/contracts/reference-data'
import { z } from 'zod'
import {
  createPortToken,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
  type ExpectedVersionConflictError,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { MedicationRuleSelection, PharmacyCatalogRow } from './domain/pharmacy-helpers.ts'

export type { MedicationRuleSelection, PharmacyCatalogRow }

export type PharmacyErrorStatus = 400 | 403 | 404 | 409 | 503

export type PharmacyWorkflowErrorCode =
  | 'CATALOG_CONFLICT'
  | 'CLINICAL_DOCUMENT_UNSIGNED'
  | 'DIAGNOSIS_UNCONFIRMED'
  | 'ROLE_NOT_ALLOWED'
  | 'WORKFLOW_CONFLICT'

export class PharmacyError extends Error {
  readonly code: string
  readonly conflict: ApiConflict | undefined
  readonly reason: string | undefined
  readonly clinicalQuality: ClinicalQualityCheck | undefined
  readonly details: Record<string, unknown> | undefined
  readonly status: PharmacyErrorStatus

  constructor(
    code: string,
    message: string,
    status?: PharmacyErrorStatus,
    conflict?: ApiConflict,
    reason?: string,
    clinicalQuality?: ClinicalQualityCheck,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'PharmacyError'
    this.code = code
    this.conflict = conflict
    this.reason = reason
    this.clinicalQuality = clinicalQuality
    this.details = details
    this.status = status ?? (code === 'ROLE_NOT_ALLOWED' ? 403 : 409)
  }
}

// ── Narrow Context Ports ────────────────────────────────────────────────────

export interface PharmacyContextPort {
  virtualTime(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'> & { scenarioRunId?: string | undefined }): string
  scenarioSupportsPrescriptionConclusion(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>): boolean
  createWorkflowError?: (
    code: PharmacyWorkflowErrorCode,
    message: string,
    conflict?: ApiConflict,
    reason?: string,
    clinicalQuality?: ClinicalQualityCheck,
    details?: Record<string, unknown>,
  ) => Error
  createInpatientError?: (
    code: string,
    message: string,
    status?: PharmacyErrorStatus,
    reason?: string,
    clinicalQuality?: ClinicalQualityCheck,
  ) => Error
}

export interface PharmacyOutpatientCaseRow {
  readonly account_id: string
  readonly case_id: string
  readonly doctor_task_id: string | null
  readonly encounter_id: string
  readonly patient_id: string
  readonly status: string
}

export interface PharmacyOutpatientCaseStatusRow {
  readonly case_id: string
  readonly encounter_id: string
  readonly patient_id: string
  readonly scenario_run_id: string
  readonly status: string
}

export interface PharmacyQueueCaseRow {
  readonly case_id: string
  readonly case_status: string
  readonly encounter_id: string
  readonly patient_id: string
  readonly prescription_id: string
}

export interface PharmacyOutpatientContextPort {
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertCaseResponsibility(context: ActorContext, caseId: string): void
  assertCasePersonalOwner?(context: ActorContext, caseId: string): void
  assertCaseReadable?(context: ActorContext, caseId: string): void
  assertExpectedVersions(expectedVersions: Record<string, string>, references: string[]): void
  assertNoLegacyPrescriptionOwner(context: ActorContext, caseId: string): void
  assertOutpatientOrderPrerequisites(
    context: ActorContext,
    caseId: string,
    purpose?: 'prescription' | 'no-medication',
  ): void
  requireDoctorCase(context: ActorContext, caseId: string): void
  caseByEncounter(context: ActorContext, encounterId: string): PharmacyOutpatientCaseRow
  readCaseById(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): PharmacyOutpatientCaseStatusRow | undefined
  readCasesByIds?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseIds: readonly string[],
  ): Map<string, PharmacyOutpatientCaseStatusRow>
  listPharmacyQueueCases(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly caseStatus: string
      readonly prescriptionIds: readonly string[]
      readonly page: number
      readonly pageSize: number
    },
  ): { readonly total: number; readonly rows: PharmacyQueueCaseRow[] }
  clearCasePrescription(context: RepositoryContext, caseId: string, prescriptionId: string, updatedAt: string): void
  bindCasePrescriptionIfUnset(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
    prescriptionId: string,
    updatedAt: string,
  ): boolean
  markCaseCompletedIfAwaitingDispense(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
    updatedAt: string,
  ): void
  reconcileCaseStatusAfterPrescriptionChange?(
    context: ActorContext,
    caseId: string,
    updatedAt: string,
  ): void
  confirmedDiagnoses(context: ActorContext, caseId: string): DiagnosisConfirmation | undefined
  patientAllergyCodes(context: ActorContext, patientId: string): ReadonlySet<string>
  patientAllergyWarnings(context: ActorContext, patientId: string): Array<{ code: string; display: string }>
  catalogItem(context: ActorContext, itemId: string, kind: 'medication'): PharmacyCatalogRow
  referenceMedicationById(context: ActorContext, itemId: string): ReferenceMedicationCatalogItem | undefined
  expectedVersionWorkflowError(
    error: ExpectedVersionConflictError,
    details: {
      code: PharmacyWorkflowErrorCode
      currentStatus: NonNullable<ApiConflict['currentStatus']>
      message: string
      owner: ApiConflict['owner']
      resource: string
    },
  ): Error
  completeScenarioIfReady(
    context: ActorContext,
    now?: string,
  ): { status: 'active' | 'completed'; effects: CommandEffect[] }
}

export interface PharmacyInpatientAdmissionBinding {
  readonly id: string
  readonly patientId: string
  readonly organizationId: string
  readonly inpatientNumber: string
  readonly wardId: string
  readonly status: 'registered' | 'admitted' | 'discharge-pending' | 'departed' | 'cleared'
  readonly financialStatus: 'open' | 'settled'
  readonly recordStatus: 'open' | 'submitted' | 'reviewed' | 'archived'
  readonly admittedAt: string | null
}

export interface PharmacyInpatientSurgeryContext {
  readonly executionId: string
  readonly procedureCode: string
  readonly procedureDisplay: string
  readonly preopOrderPolicy: PreopOrderPolicy
}

export interface PharmacyInpatientContextPort {
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  admissionBinding(context: ActorContext, admissionId: string): PharmacyInpatientAdmissionBinding
  readAdmissionBinding(context: ActorContext, admissionId: string): PharmacyInpatientAdmissionBinding
  readAdmissionDetail(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly id: string
    readonly patientId: string
    readonly status: string
    readonly versionId: string
  }
  listAdmissionsByIdsOrdered(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionIds: readonly string[],
  ): string[]
  listActiveAdmittedUnarchivedAdmissionIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlySet<string>
  assertSurgeryExecution(context: ActorContext, admissionId: string, surgeryExecutionId: string): void
  listSurgeryExecutionIdsForRequest(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
    requestId: string,
  ): string[]
  readSurgeryExecutionContext(
    context: ActorContext,
    admissionId: string,
    surgeryExecutionId: string,
  ): PharmacyInpatientSurgeryContext | undefined
  assertDrgOrderReview(
    context: ActorContext,
    admissionId: string,
    selection: z.infer<typeof inpatientOrderIssueInputSchema>['selection'],
    expectedDrgFingerprint: string,
  ): void
  readDiagnosis(
    context: ActorContext,
    admissionId: string,
  ): z.infer<typeof inpatientDiagnosisSchema>
  resolveReferenceDiagnosis(
    context: ActorContext,
    catalogItemId: string,
  ): {
    readonly id: string
    readonly system: string
    readonly version: string
    readonly code: string
    readonly display: string
    readonly sourceLocator: string
    readonly releaseId: string
  } | undefined
  recordDiagnosisConfirmation(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly revision: number
      readonly recordedAt: string
      readonly entries: ReadonlyArray<{
        readonly conditionId: string
        readonly role: 'primary' | 'secondary'
        readonly codingJson: string
        readonly note: string | null
        readonly admissionCondition: '1' | '2' | '3' | '4'
        readonly ordinal: number
      }>
    },
  ): CommandEffect[]
}

// ── Disease-pack structural ports (no L3 case-simulation imports) ───────────

export interface PharmacyDiseasePackRegistryPort {
  listEffective(): readonly EffectiveDiseasePack[]
  getOrComputeDerived?<T>(
    namespace: string,
    effective: EffectiveDiseasePack,
    compute: (effective: EffectiveDiseasePack) => T,
  ): T
}

export interface PharmacyActiveRuntimeSummary {
  readonly registry?: PharmacyDiseasePackRegistryPort
  readonly blockedPackIds?: readonly string[]
  readonly allowedPackOrderSetIds: readonly string[]
  readonly hasStageScopeRestriction: boolean
  readonly primaryPack: PackSourceSummary | undefined
  readonly sourcePacks: readonly PackSourceSummary[]
}

export interface PharmacyDiseasePackRuntimePort {
  readonly registry: PharmacyDiseasePackRegistryPort
  registryForSubject?(context: ActorContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }): PharmacyDiseasePackRegistryPort
  registryForContext?(context: ActorContext): PharmacyDiseasePackRegistryPort
  activeRuntimeSummaryForSubject(
    context: ActorContext,
    subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string },
    asOf: string,
  ): PharmacyActiveRuntimeSummary
}

// ── Legacy Draft Ownership Guard Extension Point ───────────────────────────

export interface PharmacyLegacyDraftOwnershipGuard {
  assertLegacyDraftWritable(input: {
    readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
    readonly caseId: string
    readonly groupKind: 'prescription-sheet'
    readonly operationId: string
  }): void
}

// ── Public PharmacyPort ─────────────────────────────────────────────────────

export type { DoctorRecommendationMedicationCatalogItem }

export interface PharmacySeedInventoryLotInput {
  readonly lotId: string
  readonly itemId: string
  readonly lotNumber: string
  readonly expiresOn: string
  readonly quantity: number
}

export interface PharmacyDownstreamReturnExtension {
  onReturned(input: {
    readonly context: ActorContext
    readonly subjectKind: 'outpatient' | 'inpatient'
    readonly subjectId: string
    readonly resourceId: string
    readonly source: 'internal-pharmacist-review' | 'internal-ward-nurse-verification' | 'internal-pharmacist-dispensing'
    readonly reason: string
    readonly returnedAt: string
  }): void
}

export interface PharmacyPort {
  setDownstreamReturnExtension?(extension: PharmacyDownstreamReturnExtension | undefined): void
  setDiseasePacks?(diseasePacks: PharmacyDiseasePackRuntimePort): void
  setLegacyDraftOwnershipGuard?(guard: PharmacyLegacyDraftOwnershipGuard | undefined): void
  readUncommittedPrescriptionDraft?(
    context: ActorContext,
    caseId: string,
  ): PrescriptionDraftItem[] | undefined
  seedEpochInventoryLots?(
    workspaceId: string,
    epoch: string,
    lots: readonly PharmacySeedInventoryLotInput[],
  ): void

  // Outpatient prescriptions & pharmacy queue
  outpatientMedicationCatalogSlice(
    context: ActorContext,
    rows?: Array<PharmacyCatalogRow & { config_json: string }>,
  ): {
    medications: ClinicalCatalog['medications']
    prescriptionConclusionSupported: boolean
  }
  doctorRecommendationMedications(context: ActorContext): DoctorRecommendationMedicationCatalogItem[]
  medicationConclusionState(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof doctorCaseDetailSchema>['medicationConclusion']
  completedCaseMedicationConclusion(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof doctorCompletedCaseDetailSchema>['medicationConclusion']
  medicationCompletionStatus(
    context: ActorContext,
    caseId: string,
  ): {
    hasDraft: boolean
    hasIssuedPrescription: boolean
    hasNoMedicationConclusion: boolean
    prescriptionConclusionSupported: boolean
  }
  hasNoMedicationConclusion(context: RepositoryContext, caseId: string): boolean
  hasActiveUndispensedPrescription(context: RepositoryContext, caseId: string): boolean
  listCasePrescriptionStatuses(
    context: RepositoryContext,
    caseId: string,
  ): Array<{
    readonly prescriptionId: string
    readonly category: PrescriptionCategory
    readonly status: 'draft' | 'signed' | 'paid' | 'dispensed' | 'withdrawn' | 'returned'
    readonly withdrawn: boolean
  }>
  listActiveOutpatientPrescriptionMedications?(
    context: RepositoryContext,
    caseId: string,
  ): Array<{
    readonly catalogItemId: string
    readonly external: boolean
    readonly quantity: number
    readonly unit?: string | undefined
    readonly displayName: string
  }>
  readReturnedPrescriptionResolutionSnapshot?(context: RepositoryContext, caseId: string): {
    readonly returned: ReadonlyArray<{
      readonly prescriptionId: string
      readonly batchId: string
      readonly returnedAt: string
      readonly returnWatermarkId: string
    }>
    readonly candidateReplacements: ReadonlyArray<{
      readonly prescriptionId: string
      readonly batchId: string
      readonly authoredAt: string
    }>
    readonly latestActiveNoMedication?: {
      readonly authoredAt: string
      readonly conclusionId: string
    } | undefined
  }
  findLatestUnresolvedReturnedPrescriptionId?(context: RepositoryContext, caseId: string): string | undefined
  hasUnresolvedReturnedPrescription?(context: RepositoryContext, caseId: string): boolean
  hasPrescriptionDraftState(context: RepositoryContext, caseId: string): boolean
  assertMedicationAllergies(
    context: ActorContext,
    patientId: string,
    medications: Array<{ code: string; item_id?: string; name_en?: string; name_zh?: string }>,
    reason?: string,
  ): void
  assertMedicationCatalogRules(
    medications: MedicationRuleSelection[],
    dosageReason?: PrescriptionConflictReason,
    diagnosisCodes?: readonly string[],
  ): void
  readLegacyDraftPrescriptionSummary(
    context: ActorContext,
    caseId: string,
  ): NonNullable<z.infer<typeof doctorCaseDetailSchema>['drafts']>['prescription']
  listCasePrescriptionMedicationRequestIds(context: RepositoryContext, caseId: string): string[]
  readLegacyCasePrescription(
    context: RepositoryContext,
    caseId: string,
  ): { prescription_id: string; prescription_number: string; status: string; version: number } | undefined
  readLegacyDraftPrescriptionByCase(
    context: RepositoryContext,
    caseId: string,
  ): { prescription_id: string; version: number } | undefined
  readLegacyDraftPrescriptionById(
    context: RepositoryContext,
    prescriptionId: string,
  ): { prescription_number: string; version: number } | undefined
  listLegacyPrescriptionItemsWithCatalog(
    context: ActorContext,
    prescriptionId: string,
  ): Array<{
    code: string
    config_json: string
    course_days: number
    dose_text: string
    frequency_code: string
    medication_id: string
    medication_request_id: string
    name_en: string
    name_zh: string
    price_fen: number
    quantity: number
    route_code: string
    version: number
  }>
  listLegacyPrescriptionItemIds(context: RepositoryContext, prescriptionId: string): string[]
  countEpochPrescriptions(context: RepositoryContext): number
  insertLegacyDraftPrescription(
    context: RepositoryContext,
    input: {
      readonly prescriptionId: string
      readonly caseId: string
      readonly prescriptionNumber: string
      readonly authoredBy: string
      readonly authoredAt: string
    },
  ): void
  incrementLegacyDraftPrescriptionVersion(
    context: RepositoryContext,
    prescriptionId: string,
    expectedVersion: number,
  ): boolean
  insertLegacyPrescriptionItem(
    context: RepositoryContext,
    input: {
      readonly prescriptionId: string
      readonly medicationRequestId: string
      readonly medicationId: string
      readonly snapshotJson: string
      readonly quantity: number
      readonly doseText: string
      readonly frequencyCode: string
      readonly routeCode: string
      readonly courseDays: number
    },
  ): void
  updateLegacyPrescriptionItem(
    context: RepositoryContext,
    input: {
      readonly prescriptionId: string
      readonly medicationRequestId: string
      readonly medicationId: string
      readonly snapshotJson: string
      readonly quantity: number
      readonly doseText: string
      readonly frequencyCode: string
      readonly routeCode: string
      readonly courseDays: number
    },
  ): void
  deleteLegacyPrescriptionItem(
    context: RepositoryContext,
    prescriptionId: string,
    medicationRequestId: string,
  ): void
  markLegacyPrescriptionSigned(context: RepositoryContext, prescriptionId: string, signedAt: string): void
  freezeLegacyPrescriptionItemCoverage(
    context: RepositoryContext,
    prescriptionId: string,
    medicationRequestId: string,
    unitPriceFen: number,
    coverageJson: string,
  ): void
  applySavePrescriptionDraft(
    transaction: CommandTransaction,
    input: {
      bypassChangesetOwnershipGuard?: boolean | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      items: PrescriptionDraftItem[]
    },
  ): { data: z.infer<typeof prescriptionDraftResponseSchema.shape.data>; effects: CommandEffect[] }
  applyIssuePrescription(
    transaction: CommandTransaction,
    input: {
      clinicalOverride?: ClinicalOverrideInput | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
    },
  ): {
    clinicalQuality?: ClinicalQualityReceipt | undefined
    data: z.infer<typeof issuePrescriptionResponseSchema.shape.data>
    effects: CommandEffect[]
  }
  savePrescriptionDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    items: PrescriptionDraftItem[]
  }): CommandResponse<z.infer<typeof prescriptionDraftResponseSchema.shape.data>>
  deletePrescriptionDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof prescriptionDraftResponseSchema.shape.data>>
  issuePrescription(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof issuePrescriptionResponseSchema.shape.data>>
  confirmNoMedication(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof confirmNoMedicationResponseSchema.shape.data>>
  withdrawNoMedication(input: {
    context: ActorContext
    encounterId: string
    conclusionId: string
    expectedConclusionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof withdrawNoMedicationResponseSchema.shape.data>>
  withdrawPrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    prescriptionId: string
  }): CommandResponse<z.infer<typeof withdrawPrescriptionResponseSchema.shape.data>>
  pharmacyQueue(input: {
    context: ActorContext
    page: number
    pageSize: number
    status: 'completed' | 'exception' | 'pending'
  }): {
    items: unknown[]
    page: number
    pageSize: number
    total: number
  }
  returnPrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    prescriptionId: string
  }): CommandResponse<z.infer<typeof returnPrescriptionResponseSchema.shape.data>>
  reviewPrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    note: string
    prescriptionId: string
  }): CommandResponse<z.infer<typeof prescriptionReviewResponseSchema.shape.data>>
  dispensePrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    lotSelections: Array<{
      expectedVersion: number
      lotId: string
      quantity: number
    }>
    prescriptionId: string
  }): CommandResponse<z.infer<typeof dispenseResponseSchema.shape.data>>

  // Order-set templates & drafts
  listOrderSetTemplates(context: ActorContext, scope?: OrderSetScope): OrderSetTemplateList
  readOutpatientOrderSetDrafts(
    context: ActorContext,
    caseId: string,
    templateId?: OrderSetTemplateId,
  ): OrderSetDraftBundle
  readInpatientOrderSetDrafts(
    context: ActorContext,
    admissionId: string,
    options?: {
      readonly surgeryExecutionId?: string | undefined
      readonly templateId?: OrderSetTemplateId | undefined
    },
  ): OrderSetDraftBundle

  // Inpatient pharmacy, clinical catalog, orders, executions & PRN
  inpatientPharmacyList(context: ActorContext): z.infer<typeof inpatientPharmacyListSchema>
  readInpatientPharmacy(context: ActorContext, admissionId: string): z.infer<typeof inpatientPharmacySchema>
  inpatientClinicalCatalog(context: ActorContext): z.infer<typeof inpatientFullCatalogSchema>
  readInpatientClinical(context: ActorContext, admissionId: string): z.infer<typeof inpatientFullClinicalSchema>
  issueInpatientOrder(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>>
  returnInpatientOrder(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'return' | 'dispense-return'): CommandResponse<z.infer<typeof inpatientOrderReturnResponseSchema.shape.data>>
  actionInpatientOrder(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'verify' | 'request-stop' | 'verify-stop',
  ): CommandResponse<z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>>
  dispenseInpatientExecution(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientPharmacyResponseSchema.shape.data>>
  administerInpatientExecution(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>>
  completeInpatientServiceExecution(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>>
  requestInpatientPrnExecution(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>>
  readInpatientCharges(context: ActorContext, admissionId: string): z.infer<typeof inpatientChargesSchema>
  reverseInpatientCharge(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientChargesResponseSchema.shape.data>>
  confirmInpatientDiagnosis(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>>
  applyDueInpatientExecutions(
    context: ActorContext,
    from: string,
    through: string,
    effects: CommandEffect[],
  ): void
  hasPendingInpatientOrders(context: RepositoryContext, admissionId: string): boolean
  hasPendingInpatientExecutions(context: RepositoryContext, admissionId: string): boolean
  previewAutoStopPreopOrders(
    context: ActorContext,
    admissionId: string,
    requestId: string,
  ): InpatientSurgeryAutoStopOrderPreview[]
  requestStopInpatientOrdersForSurgeryCompletion(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    executionId: string,
    procedureDisplay: string,
    effects: CommandEffect[],
  ): void
  listInpatientSurgeryMedications(
    context: RepositoryContext,
    executionId: string,
  ): Array<{
    medication_use_id: string
    administration_id: string
    medication_id: string
    catalog_version: number
    display: string
    dose_text: string
    quantity: number
    unit: string
    route_code: MedicationRoute
    price_fen: number
    amount_fen: number
    recorded_at: string
    recorded_by: string
    practitioner_role_id: string
    note: string
  }>
  insertInpatientSurgeryMedication(
    context: RepositoryContext,
    input: {
      readonly medicationUseId: string
      readonly executionId: string
      readonly administrationId: string
      readonly medicationId: string
      readonly catalogVersion: number
      readonly display: string
      readonly doseText: string
      readonly quantity: number
      readonly unit: string
      readonly routeCode: MedicationRoute
      readonly priceFen: number
      readonly amountFen: number
      readonly recordedAt: string
      readonly recordedBy: string
      readonly practitionerRoleId: string
      readonly note: string
    },
  ): void
  listInventoryLotsByMedication(
    context: RepositoryContext,
    medicationId: string,
  ): Array<{ id: string; version: number; quantityOnHand: number; expiresOn: string }>
  hasInventoryLotForMedication(context: RepositoryContext, medicationId: string): boolean
  insertInventoryLot(
    context: RepositoryContext,
    input: {
      readonly lotId: string
      readonly medicationId: string
      readonly locationId: string
      readonly lotNumber: string
      readonly expiresOn: string
      readonly quantityOnHand: number
    },
  ): void
  listInpatientCatalogMedications(
    context: ActorContext,
    ids?: string[],
  ): ReadonlyArray<InpatientCatalogCandidate['medication']>
  listInpatientMedicationsForHistory(
    context: RepositoryContext,
    admissionId: string,
  ): Array<{
    display: string
    doseText: string
    frequencyCode: string
    routeCode: MedicationRoute
    state: 'signed' | 'verified' | 'stop-requested' | 'stopped' | 'completed'
  }>
  assertInpatientAdmitted(
    context: ActorContext,
    admissionId: string,
  ): PharmacyInpatientAdmissionBinding
  readInpatientOrderFacts(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly orders: z.infer<typeof inpatientFullClinicalSchema>['orders']
    readonly executions: z.infer<typeof inpatientFullClinicalSchema>['executions']
    readonly dispenses: z.infer<typeof inpatientFullClinicalSchema>['dispenses']
    readonly charges: z.infer<typeof inpatientFullClinicalSchema>['charges']
  }
  readInpatientOrderChargeFacts(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly charges: z.infer<typeof inpatientChargesSchema>['charges']
    readonly chargesFen: number
  }
  readInpatientOrderDiagnosis(
    context: ActorContext,
    admissionId: string,
  ): z.infer<typeof inpatientDiagnosisSchema>
  readInpatientOrdersCatalog(context: ActorContext): {
    readonly medications: ReadonlyArray<{ readonly id: string; readonly version: number; readonly display: string; readonly priceFen: number }>
    readonly services: ReadonlyArray<{ readonly id: string; readonly version: number; readonly display: string; readonly priceFen: number }>
  }
  listPendingInpatientOrders(
    context: RepositoryContext,
    admissionId: string,
  ): Array<{
    readonly orderId: string
    readonly kind: string
    readonly display: string
    readonly duration: string
    readonly frequencyCode: z.infer<typeof medicationFrequencySchema>
    readonly doseQuantity: number
    readonly priceFen: number
    readonly pendingExecutions: number
  }>
  readInpatientOrderDependencyFacts(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly orders: Array<{ readonly order_id: string; readonly version: number; readonly state: string }>
    readonly executions: Array<{ readonly execution_id: string; readonly version: number; readonly status: string }>
    readonly catalogPrices: {
      readonly medications: [string, number, number][]
      readonly services: [string, number, number][]
    }
  }
}

export const PHARMACY_PORT = createPortToken<PharmacyPort>('pharmacy.service', {
  owner: 'pharmacy',
  description: 'Outpatient prescriptions, inpatient medication and service orders, verification/execution/dispensing, pharmacy inventory, and order-set templates & drafts',
})

// ── Consumer-Defined Peer & Reverse Ports ───────────────────────────────────

export interface PharmacySimulationPolicyPort {
  scenarioSupportsPrescriptionConclusion(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): boolean
}

export interface PharmacyDrgOrderReviewPort {
  assertOrderReview(
    context: ActorContext,
    admissionId: string,
    selection: z.infer<typeof inpatientOrderIssueInputSchema>['selection'],
    expectedDrgFingerprint: string,
  ): void
}

export interface PharmacyScopeLookupPort {
  findPrescriptionCaseId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    resourceId: string,
    resourceKind?: 'Prescription' | 'PrescriptionReview' | 'MedicationRequest',
  ): string | undefined
}

export const PHARMACY_OUTPATIENT_PEER_PORT = createPortToken<PharmacyOutpatientContextPort>(
  'pharmacy.outpatient-peer',
  {
    owner: 'pharmacy',
    description: 'Consumer-defined outpatient context port implemented by outpatient',
  },
)

export const PHARMACY_INPATIENT_PEER_PORT = createPortToken<PharmacyInpatientContextPort>(
  'pharmacy.inpatient-peer',
  {
    owner: 'pharmacy',
    description: 'Consumer-defined inpatient context port implemented by inpatient',
  },
)

export const PHARMACY_SIMULATION_POLICY_PORT = createPortToken<PharmacySimulationPolicyPort>(
  'pharmacy.simulation-policy',
  {
    owner: 'pharmacy',
    description: 'Consumer-defined sandbox scenario policy port implemented by case-simulation in sandbox world only',
  },
)

export const PHARMACY_DRG_ORDER_REVIEW_PORT = createPortToken<PharmacyDrgOrderReviewPort>(
  'pharmacy.drg-order-review',
  {
    owner: 'pharmacy',
    description: 'Consumer-defined optional DRG order review port implemented by drg-cn when enabled',
  },
)

export const PHARMACY_SCOPE_LOOKUP_PORT = createPortToken<PharmacyScopeLookupPort>(
  'pharmacy.scope-lookup',
  {
    owner: 'pharmacy',
    description: 'Read-only pharmacy prescription scope lookup for agent-runtime patient scope guard',
  },
)

export interface PharmacyChangesetExecutionResult {
  readonly catalogOperationId: string
  readonly commandOperation: string
  readonly data: Record<string, unknown>
  readonly effects: readonly CommandEffect[]
  readonly warnings: readonly string[]
  readonly updatedVersions: Readonly<Record<string, string>>
}

export interface PharmacyChangesetExecutorPort {
  executePrescriptionSheetGroup(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly encounterId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult
  executeMedicationConclusionGroup(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly encounterId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult
  executeInpatientOrderIssueGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult
  executeInpatientOrderRequestStopGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult
}

export const PHARMACY_CHANGESET_EXECUTOR_PORT = createPortToken<PharmacyChangesetExecutorPort>(
  'pharmacy.changeset-executor',
  {
    owner: 'pharmacy',
    description: 'Internal changeset group executor for outpatient prescription-sheet/medication-conclusion and inpatient-order (issue/request-stop) groups',
  },
)
