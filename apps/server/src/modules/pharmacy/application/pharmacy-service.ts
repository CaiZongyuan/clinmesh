import type {
  OrderSetScope,
  OrderSetTemplateId,
} from '@clinmesh/contracts/order-set-templates'
import type { ActorContext, CommandEffect, CommandTransaction, RepositoryContext } from '../../../kernel/index.ts'
import type {
  MedicationRuleSelection,
  PharmacyCatalogRow,
  PharmacyChangesetExecutorPort,
  PharmacyDiseasePackRuntimePort,
  PharmacyDownstreamReturnExtension,
  PharmacyLegacyDraftOwnershipGuard,
  PharmacyPort,
  PharmacySeedInventoryLotInput,
} from '../ports.ts'
import type { PharmacyRepository } from '../infra/pharmacy-repository.ts'
import type { InpatientOrders } from './inpatient-orders.ts'
import type { OrderSetDraftService } from './order-set-draft-service.ts'
import type { OutpatientPrescriptionService } from './outpatient-prescription-service.ts'

export interface PharmacyServiceOptions {
  readonly inpatientOrders: InpatientOrders
  readonly orderSets: OrderSetDraftService
  readonly outpatientPrescriptions: OutpatientPrescriptionService
  readonly repository?: PharmacyRepository | undefined
}

/**
 * Facade implementing `PharmacyPort` for the L2 `pharmacy` module.
 * Coordinates outpatient prescriptions, inpatient orders/executions/dispensing,
 * pharmacy queue/inventory, and clinical order-set templates & drafts.
 */
export class PharmacyService implements PharmacyPort {
  readonly #inpatientOrders: InpatientOrders
  readonly #orderSets: OrderSetDraftService
  readonly #outpatientPrescriptions: OutpatientPrescriptionService
  readonly #repository: PharmacyRepository | undefined

  constructor(options: PharmacyServiceOptions) {
    this.#inpatientOrders = options.inpatientOrders
    this.#orderSets = options.orderSets
    this.#outpatientPrescriptions = options.outpatientPrescriptions
    this.#repository = options.repository
  }

  setDiseasePacks(diseasePacks: PharmacyDiseasePackRuntimePort): void {
    this.#orderSets.setDiseasePacks(diseasePacks)
  }

  setDownstreamReturnExtension(extension: PharmacyDownstreamReturnExtension | undefined): void {
    this.#outpatientPrescriptions.setDownstreamReturnExtension(extension)
    this.#inpatientOrders.setDownstreamReturnExtension(extension)
  }

  setLegacyDraftOwnershipGuard(guard: PharmacyLegacyDraftOwnershipGuard | undefined): void {
    this.#outpatientPrescriptions.setLegacyDraftOwnershipGuard(guard)
  }

  createChangesetExecutor(): PharmacyChangesetExecutorPort {
    return {
      executePrescriptionSheetGroup: (input) => (
        this.#outpatientPrescriptions.executeChangesetPrescriptionSheetGroup(input)
      ),
      executeMedicationConclusionGroup: (input) => (
        this.#outpatientPrescriptions.executeChangesetMedicationConclusionGroup(input)
      ),
      executeInpatientOrderIssueGroup: (input) => (
        this.#inpatientOrders.executeChangesetOrderIssueGroup(input)
      ),
      executeInpatientOrderRequestStopGroup: (input) => (
        this.#inpatientOrders.executeChangesetOrderRequestStopGroup(input)
      ),
    }
  }

  readUncommittedPrescriptionDraft(context: ActorContext, caseId: string) {
    return this.#outpatientPrescriptions.readUncommittedPrescriptionDraft(context, caseId)
  }

  seedEpochInventoryLots(
    workspaceId: string,
    epoch: string,
    lots: readonly PharmacySeedInventoryLotInput[],
  ): void {
    this.#repository?.seedEpochInventoryLots(workspaceId, epoch, lots)
  }

  // ── Outpatient prescriptions & pharmacy queue ─────────────────────────────

  outpatientMedicationCatalogSlice(
    context: ActorContext,
    rows?: Array<PharmacyCatalogRow & { config_json: string }>,
  ) {
    return this.#outpatientPrescriptions.catalogSlice(context, rows)
  }

  doctorRecommendationMedications(context: ActorContext) {
    return this.#outpatientPrescriptions.doctorRecommendationMedications(context)
  }

  medicationConclusionState(context: ActorContext, caseId: string) {
    return this.#outpatientPrescriptions.medicationConclusionState(context, caseId)
  }

  completedCaseMedicationConclusion(context: ActorContext, caseId: string) {
    return this.#outpatientPrescriptions.completedCaseMedicationConclusion(context, caseId)
  }

  medicationCompletionStatus(context: ActorContext, caseId: string) {
    return this.#outpatientPrescriptions.medicationCompletionStatus(context, caseId)
  }

  hasNoMedicationConclusion(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.hasNoMedicationConclusion(context, caseId)
  }

  hasActiveUndispensedPrescription(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.hasActiveUndispensedPrescription(context, caseId)
  }

  listCasePrescriptionStatuses(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.listCasePrescriptionStatuses(context, caseId)
  }

  listActiveOutpatientPrescriptionMedications(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.listActiveOutpatientPrescriptionMedications(context, caseId)
  }

  readReturnedPrescriptionResolutionSnapshot(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.readReturnedPrescriptionResolutionSnapshot(context, caseId)
  }

  findLatestUnresolvedReturnedPrescriptionId(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.findLatestUnresolvedReturnedPrescriptionId(context, caseId)
  }

  hasUnresolvedReturnedPrescription(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.hasUnresolvedReturnedPrescription(context, caseId)
  }

  hasPrescriptionDraftState(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.hasPrescriptionDraftState(context, caseId)
  }

  assertMedicationAllergies(
    context: ActorContext,
    patientId: string,
    medications: Array<{ code: string; item_id?: string; name_en?: string; name_zh?: string }>,
    reason?: string,
  ): void {
    this.#outpatientPrescriptions.assertMedicationAllergies(context, patientId, medications, reason)
  }

  assertMedicationCatalogRules(
    medications: MedicationRuleSelection[],
    dosageReason?: Parameters<PharmacyPort['assertMedicationCatalogRules']>[1],
    diagnosisCodes?: readonly string[],
  ): void {
    this.#outpatientPrescriptions.assertMedicationCatalogRules(medications, dosageReason, diagnosisCodes)
  }

  readLegacyDraftPrescriptionSummary(context: ActorContext, caseId: string) {
    return this.#outpatientPrescriptions.readLegacyDraftPrescriptionSummary(context, caseId)
  }

  listCasePrescriptionMedicationRequestIds(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.listCasePrescriptionMedicationRequestIds(context, caseId)
  }

  readLegacyCasePrescription(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.readLegacyCasePrescription(context, caseId)
  }

  readLegacyDraftPrescriptionByCase(context: RepositoryContext, caseId: string) {
    return this.#outpatientPrescriptions.readLegacyDraftPrescriptionByCase(context, caseId)
  }

  readLegacyDraftPrescriptionById(context: RepositoryContext, prescriptionId: string) {
    return this.#outpatientPrescriptions.readLegacyDraftPrescriptionById(context, prescriptionId)
  }

  listLegacyPrescriptionItemsWithCatalog(context: ActorContext, prescriptionId: string) {
    return this.#outpatientPrescriptions.listLegacyPrescriptionItemsWithCatalog(context, prescriptionId)
  }

  listLegacyPrescriptionItemIds(context: RepositoryContext, prescriptionId: string) {
    return this.#outpatientPrescriptions.listLegacyPrescriptionItemIds(context, prescriptionId)
  }

  countEpochPrescriptions(context: RepositoryContext) {
    return this.#outpatientPrescriptions.countEpochPrescriptions(context)
  }

  insertLegacyDraftPrescription(
    context: RepositoryContext,
    input: Parameters<PharmacyPort['insertLegacyDraftPrescription']>[1],
  ): void {
    this.#outpatientPrescriptions.insertLegacyDraftPrescription(context, input)
  }

  incrementLegacyDraftPrescriptionVersion(
    context: RepositoryContext,
    prescriptionId: string,
    expectedVersion: number,
  ): boolean {
    return this.#outpatientPrescriptions.incrementLegacyDraftPrescriptionVersion(
      context,
      prescriptionId,
      expectedVersion,
    )
  }

  insertLegacyPrescriptionItem(
    context: RepositoryContext,
    input: Parameters<PharmacyPort['insertLegacyPrescriptionItem']>[1],
  ): void {
    this.#outpatientPrescriptions.insertLegacyPrescriptionItem(context, input)
  }

  updateLegacyPrescriptionItem(
    context: RepositoryContext,
    input: Parameters<PharmacyPort['updateLegacyPrescriptionItem']>[1],
  ): void {
    this.#outpatientPrescriptions.updateLegacyPrescriptionItem(context, input)
  }

  deleteLegacyPrescriptionItem(
    context: RepositoryContext,
    prescriptionId: string,
    medicationRequestId: string,
  ): void {
    this.#outpatientPrescriptions.deleteLegacyPrescriptionItem(context, prescriptionId, medicationRequestId)
  }

  markLegacyPrescriptionSigned(context: RepositoryContext, prescriptionId: string, signedAt: string): void {
    this.#outpatientPrescriptions.markLegacyPrescriptionSigned(context, prescriptionId, signedAt)
  }

  freezeLegacyPrescriptionItemCoverage(
    context: RepositoryContext,
    prescriptionId: string,
    medicationRequestId: string,
    unitPriceFen: number,
    coverageJson: string,
  ): void {
    this.#outpatientPrescriptions.freezeLegacyPrescriptionItemCoverage(
      context,
      prescriptionId,
      medicationRequestId,
      unitPriceFen,
      coverageJson,
    )
  }

  applySavePrescriptionDraft(
    transaction: CommandTransaction,
    input: Parameters<PharmacyPort['applySavePrescriptionDraft']>[1],
  ) {
    return this.#outpatientPrescriptions.applySavePrescriptionDraft(transaction, input)
  }

  applyIssuePrescription(
    transaction: CommandTransaction,
    input: Parameters<PharmacyPort['applyIssuePrescription']>[1],
  ) {
    return this.#outpatientPrescriptions.applyIssuePrescription(transaction, input)
  }

  savePrescriptionDraft(input: Parameters<PharmacyPort['savePrescriptionDraft']>[0]) {
    return this.#outpatientPrescriptions.savePrescriptionDraft(input)
  }

  deletePrescriptionDraft(input: Parameters<PharmacyPort['deletePrescriptionDraft']>[0]) {
    return this.#outpatientPrescriptions.deletePrescriptionDraft(input)
  }

  issuePrescription(input: Parameters<PharmacyPort['issuePrescription']>[0]) {
    return this.#outpatientPrescriptions.issuePrescription(input)
  }

  confirmNoMedication(input: Parameters<PharmacyPort['confirmNoMedication']>[0]) {
    return this.#outpatientPrescriptions.confirmNoMedication(input)
  }

  withdrawNoMedication(input: Parameters<PharmacyPort['withdrawNoMedication']>[0]) {
    return this.#outpatientPrescriptions.withdrawNoMedication(input)
  }

  withdrawPrescription(input: Parameters<PharmacyPort['withdrawPrescription']>[0]) {
    return this.#outpatientPrescriptions.withdrawPrescription(input)
  }

  pharmacyQueue(input: Parameters<PharmacyPort['pharmacyQueue']>[0]) {
    return this.#outpatientPrescriptions.pharmacyQueue(input)
  }

  returnPrescription(input: Parameters<PharmacyPort['returnPrescription']>[0]) {
    return this.#outpatientPrescriptions.returnPrescription(input)
  }

  reviewPrescription(input: Parameters<PharmacyPort['reviewPrescription']>[0]) {
    return this.#outpatientPrescriptions.reviewPrescription(input)
  }

  dispensePrescription(input: Parameters<PharmacyPort['dispensePrescription']>[0]) {
    return this.#outpatientPrescriptions.dispensePrescription(input)
  }

  // ── Order-set templates & drafts ──────────────────────────────────────────

  listOrderSetTemplates(context: ActorContext, scope?: OrderSetScope) {
    return this.#orderSets.listTemplates(context, scope)
  }

  readOutpatientOrderSetDrafts(context: ActorContext, caseId: string, templateId?: OrderSetTemplateId) {
    return this.#orderSets.readOutpatient(context, caseId, templateId)
  }

  readInpatientOrderSetDrafts(
    context: ActorContext,
    admissionId: string,
    options?: {
      readonly surgeryExecutionId?: string | undefined
      readonly templateId?: OrderSetTemplateId | undefined
    },
  ) {
    return this.#orderSets.readInpatient(context, admissionId, options)
  }

  // ── Inpatient pharmacy, clinical catalog, orders, executions & PRN ────────

  inpatientPharmacyList(context: ActorContext) {
    return this.#inpatientOrders.pharmacyList(context)
  }

  readInpatientPharmacy(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.pharmacy(context, admissionId)
  }

  inpatientClinicalCatalog(context: ActorContext) {
    return this.#inpatientOrders.catalog(context)
  }

  readInpatientClinical(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.read(context, admissionId)
  }

  issueInpatientOrder(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatientOrders.issue(context, raw, idempotencyKey)
  }

  returnInpatientOrder(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'return' | 'dispense-return') {
    return this.#inpatientOrders.returnOrder(context, raw, idempotencyKey, action)
  }

  actionInpatientOrder(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'verify' | 'request-stop' | 'verify-stop',
  ) {
    return this.#inpatientOrders.action(context, raw, idempotencyKey, action)
  }

  dispenseInpatientExecution(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatientOrders.dispense(context, raw, idempotencyKey)
  }

  administerInpatientExecution(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatientOrders.administer(context, raw, idempotencyKey)
  }

  completeInpatientServiceExecution(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatientOrders.completeService(context, raw, idempotencyKey)
  }

  requestInpatientPrnExecution(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatientOrders.requestPrn(context, raw, idempotencyKey)
  }

  readInpatientCharges(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.charges(context, admissionId)
  }

  reverseInpatientCharge(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatientOrders.reverseCharge(context, raw, idempotencyKey)
  }

  confirmInpatientDiagnosis(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatientOrders.confirmDiagnosis(context, raw, idempotencyKey)
  }

  applyDueInpatientExecutions(context: ActorContext, from: string, through: string, effects: CommandEffect[]): void {
    this.#inpatientOrders.applyDueExecutions(context, from, through, effects)
  }

  hasPendingInpatientOrders(context: RepositoryContext, admissionId: string): boolean {
    return this.#inpatientOrders.hasPendingOrders(context, admissionId)
  }

  hasPendingInpatientExecutions(context: RepositoryContext, admissionId: string): boolean {
    return this.#inpatientOrders.hasPendingExecutions(context, admissionId)
  }

  previewAutoStopPreopOrders(context: ActorContext, admissionId: string, requestId: string) {
    return this.#inpatientOrders.previewAutoStopPreopOrders(context, admissionId, requestId)
  }

  requestStopInpatientOrdersForSurgeryCompletion(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    executionId: string,
    procedureDisplay: string,
    effects: CommandEffect[],
  ): void {
    this.#inpatientOrders.requestStopForSurgeryCompletion(
      context,
      admissionId,
      requestId,
      executionId,
      procedureDisplay,
      effects,
    )
  }

  listInpatientSurgeryMedications(context: RepositoryContext, executionId: string) {
    return this.#inpatientOrders.listSurgeryMedications(context, executionId)
  }

  insertInpatientSurgeryMedication(
    context: RepositoryContext,
    input: Parameters<PharmacyPort['insertInpatientSurgeryMedication']>[1],
  ): void {
    this.#inpatientOrders.insertSurgeryMedication(context, input)
  }

  listInventoryLotsByMedication(context: RepositoryContext, medicationId: string) {
    return this.#inpatientOrders.listInventoryLotsByMedication(context, medicationId)
  }

  hasInventoryLotForMedication(context: RepositoryContext, medicationId: string): boolean {
    return this.#inpatientOrders.hasInventoryLotForMedication(context, medicationId)
  }

  insertInventoryLot(
    context: RepositoryContext,
    input: Parameters<PharmacyPort['insertInventoryLot']>[1],
  ): void {
    this.#inpatientOrders.insertInventoryLot(context, input)
  }

  listInpatientCatalogMedications(context: ActorContext, ids?: string[]) {
    return this.#inpatientOrders.medications(context, ids)
  }

  listInpatientMedicationsForHistory(context: RepositoryContext, admissionId: string) {
    return this.#inpatientOrders.listMedicationsForHistory(context, admissionId)
  }

  assertInpatientAdmitted(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.assertAdmitted(context, admissionId)
  }

  readInpatientOrderFacts(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.facts(context, admissionId)
  }

  readInpatientOrderChargeFacts(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.chargeFacts(context, admissionId)
  }

  readInpatientOrderDiagnosis(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.diagnosis(context, admissionId)
  }

  readInpatientOrdersCatalog(context: ActorContext) {
    return this.#inpatientOrders.medicationsAndServices(context)
  }

  listPendingInpatientOrders(context: RepositoryContext, admissionId: string) {
    return this.#inpatientOrders.listPendingOrders(context, admissionId)
  }

  readInpatientOrderDependencyFacts(context: ActorContext, admissionId: string) {
    return this.#inpatientOrders.readOrderDependencyFacts(context, admissionId)
  }
}
