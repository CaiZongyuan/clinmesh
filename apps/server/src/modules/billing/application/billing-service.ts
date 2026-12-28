import { createHash } from 'node:crypto'
import type { LaboratoryServiceSnapshot, OutpatientInvestigationPrice } from '@clinmesh/contracts/his'
import type {
  InpatientCosts,
  InpatientDrgSimulation,
  InpatientDrgSimulationInput,
  InpatientMaterialReservationBatchInput,
  InpatientMaterialReservationList,
  InpatientSurgeryUsage,
} from '@clinmesh/contracts/inpatient-drg-simulation'
import type { InpatientMaterialPlanBasis } from '@clinmesh/contracts/inpatient-material-plan'
import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import type { InsuranceTarget } from '@clinmesh/contracts/insurance'
import type { ActorContext, CommandEffect, CommandTransaction, RepositoryContext } from '../../../kernel/index.ts'
import {
  laboratoryOutpatientPrice,
  serviceOutpatientPrice,
  syntheticOutpatientInvestigationPrice,
  type InvestigationCategory,
} from '../domain/investigation-pricing.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import {
  BillingError,
  type BillingCostProjectionResult,
  type BillingInpatientContextPort,
  type BillingInpatientOrderFacts,
  type BillingMaterialEstimateCurrent,
  type BillingOutpatientPaymentsPort,
  type BillingPendingMaterialDraft,
  type BillingPlannedMaterialInput,
  type BillingPort,
  type BillingReservationDependencyRow,
  type DrgMaterialEstimateReadPort,
  type InpatientDrgAgentAnalysis,
  type InpatientSurgeryView,
} from '../ports.ts'
import type { InpatientBilling } from './inpatient-billing.ts'
import {
  assertInpatientCostExplanation,
  readInpatientCostsFromDeps,
  readInpatientSurgeryUsageFromDeps,
} from './inpatient-costs.ts'
import type { InpatientFinancialAdjustments } from './inpatient-financial-adjustments.ts'
import type { InpatientInsuranceAdjustments } from './inpatient-insurance-adjustments.ts'
import { readPendingMaterialDraftsFromDeps } from './inpatient-material-cost-projection.ts'
import type { InpatientMaterialEstimate } from './inpatient-material-estimate.ts'
import type { InpatientMaterialPlans } from './inpatient-material-plans.ts'
import type { InpatientMaterialReservations } from './inpatient-material-reservations.ts'
import type { InpatientPayments } from './inpatient-payments.ts'
import type { InsuranceService } from './insurance-service.ts'
import type { OutpatientInvestigationBilling } from './outpatient-investigation-billing.ts'
import { readOutpatientInsuranceAllocationsFromRepository } from './outpatient-insurance.ts'
import type { OutpatientRefunds } from './outpatient-refunds.ts'

export interface BillingServiceOptions {
  readonly insurance: InsuranceService
  readonly outpatientRefunds: OutpatientRefunds
  readonly outpatientPayments?: BillingOutpatientPaymentsPort | undefined
  readonly billingRepository?: BillingRepository | undefined
  readonly outpatientInvestigationBilling?: OutpatientInvestigationBilling | undefined
  readonly inpatientBilling?: InpatientBilling | undefined
  readonly inpatientRepository?: InpatientBillingRepository | undefined
  readonly inpatientContext?: BillingInpatientContextPort | undefined
  readonly inpatientPayments?: InpatientPayments | undefined
  readonly inpatientFinancialAdjustments?: InpatientFinancialAdjustments | undefined
  readonly inpatientInsuranceAdjustments?: InpatientInsuranceAdjustments | undefined
  readonly materialEstimates?: InpatientMaterialEstimate | undefined
  readonly materialPlans?: InpatientMaterialPlans | undefined
  readonly materialReservations?: InpatientMaterialReservations | undefined
  readonly onAttachDrgReadPort?: (port: DrgMaterialEstimateReadPort | undefined) => void
}

export class BillingService implements BillingPort {
  readonly #insurance: InsuranceService
  readonly #outpatientRefunds: OutpatientRefunds
  readonly #outpatientPayments: BillingOutpatientPaymentsPort | undefined
  readonly #billingRepository: BillingRepository | undefined
  readonly #outpatientInvestigationBilling: OutpatientInvestigationBilling | undefined
  readonly #inpatientBilling: InpatientBilling | undefined
  readonly #inpatientRepository: InpatientBillingRepository | undefined
  readonly #inpatientContext: BillingInpatientContextPort | undefined
  readonly #inpatientPayments: InpatientPayments | undefined
  readonly #inpatientFinancialAdjustments: InpatientFinancialAdjustments | undefined
  readonly #inpatientInsuranceAdjustments: InpatientInsuranceAdjustments | undefined
  readonly #materialEstimates: InpatientMaterialEstimate | undefined
  readonly #materialPlans: InpatientMaterialPlans | undefined
  readonly #materialReservations: InpatientMaterialReservations | undefined
  readonly #onAttachDrgReadPort: ((port: DrgMaterialEstimateReadPort | undefined) => void) | undefined
  #drgReadPort: DrgMaterialEstimateReadPort | undefined

  constructor(options: BillingServiceOptions) {
    this.#insurance = options.insurance
    this.#outpatientRefunds = options.outpatientRefunds
    this.#outpatientPayments = options.outpatientPayments
    this.#billingRepository = options.billingRepository
    this.#outpatientInvestigationBilling = options.outpatientInvestigationBilling
    this.#inpatientBilling = options.inpatientBilling
    this.#inpatientRepository = options.inpatientRepository
    this.#inpatientContext = options.inpatientContext
    this.#inpatientPayments = options.inpatientPayments
    this.#inpatientFinancialAdjustments = options.inpatientFinancialAdjustments
    this.#inpatientInsuranceAdjustments = options.inpatientInsuranceAdjustments
    this.#materialEstimates = options.materialEstimates
    this.#materialPlans = options.materialPlans
    this.#materialReservations = options.materialReservations
    this.#onAttachDrgReadPort = options.onAttachDrgReadPort
  }

  attachDrgReadPort(port: DrgMaterialEstimateReadPort): void {
    this.#drgReadPort = port
    this.#onAttachDrgReadPort?.(port)
  }

  detachDrgReadPort(): void {
    this.#drgReadPort = undefined
    this.#onAttachDrgReadPort?.(undefined)
  }

  close(): void {
    this.#materialEstimates?.close()
  }

  #require<T>(service: T | undefined, name: string): T {
    if (service === undefined) {
      throw new BillingError('BILLING_SUBSERVICE_UNAVAILABLE', `Billing capability "${name}" is not wired`, 503)
    }
    return service
  }

  // ── Shared insurance ────────────────────────────────────────────────────────

  readInsuranceState(context: ActorContext, target: InsuranceTarget) {
    return this.#insurance.state(context, target)
  }

  previewInsurance(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#insurance.preview(context, raw, idempotencyKey)
  }

  confirmInsurance(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#insurance.confirm(context, raw, idempotencyKey)
  }

  cancelInsurance(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#insurance.cancel(context, raw, idempotencyKey)
  }

  // ── Outpatient billing, payments & refunds ──────────────────────────────────

  billingCase(input: Parameters<BillingOutpatientPaymentsPort['billingCase']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').billingCase(input)
  }

  billingQueue(input: Parameters<BillingOutpatientPaymentsPort['billingQueue']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').billingQueue(input)
  }

  previewPayment(input: Parameters<BillingOutpatientPaymentsPort['previewPayment']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').previewPayment(input)
  }

  confirmPayment(input: Parameters<BillingOutpatientPaymentsPort['confirmPayment']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').confirmPayment(input)
  }

  recoverPayment(input: Parameters<BillingOutpatientPaymentsPort['recoverPayment']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').recoverPayment(input)
  }

  previewMultiChargePayment(input: Parameters<BillingOutpatientPaymentsPort['previewMultiChargePayment']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').previewMultiChargePayment(input)
  }

  confirmMultiChargePayment(input: Parameters<BillingOutpatientPaymentsPort['confirmMultiChargePayment']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').confirmMultiChargePayment(input)
  }

  recoverMultiChargePayment(input: Parameters<BillingOutpatientPaymentsPort['recoverMultiChargePayment']>[0]) {
    return this.#require(this.#outpatientPayments, 'outpatientPayments').recoverMultiChargePayment(input)
  }

  readOutpatientRefunds(context: ActorContext, caseId: string) {
    return this.#outpatientRefunds.read(context, caseId)
  }

  adjustOutpatientCharge(
    context: ActorContext,
    caseId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    return this.#outpatientRefunds.adjust(context, caseId, raw, expectedVersions, idempotencyKey)
  }

  previewOutpatientRefundAllocation(
    context: ActorContext,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    return this.#outpatientRefunds.previewAllocation(context, raw, expectedVersions, idempotencyKey)
  }

  previewOutpatientRefund(
    context: ActorContext,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    return this.#outpatientRefunds.preview(context, raw, expectedVersions, idempotencyKey)
  }

  confirmOutpatientRefund(
    context: ActorContext,
    previewId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    return this.#outpatientRefunds.confirm(context, previewId, raw, expectedVersions, idempotencyKey)
  }

  recoverOutpatientRefund(
    context: ActorContext,
    refundId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    return this.#outpatientRefunds.recover(context, refundId, raw, expectedVersions, idempotencyKey)
  }

  // ── Inpatient payments & refunds ────────────────────────────────────────────

  readInpatientPayments(context: ActorContext, admissionId: string) {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').read(context, admissionId)
  }

  previewInpatientPayment(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').preview(context, raw, idempotencyKey)
  }

  confirmInpatientPayment(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').confirm(context, raw, idempotencyKey)
  }

  recoverInpatientPayment(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').recover(context, raw, idempotencyKey)
  }

  previewInpatientRefund(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').refundPreview(context, raw, idempotencyKey)
  }

  confirmInpatientRefund(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').refundConfirm(context, raw, idempotencyKey)
  }

  recoverInpatientRefund(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').refundRecover(context, raw, idempotencyKey)
  }

  // ── Inpatient financial & insurance adjustments ─────────────────────────────

  readInpatientFinancialAdjustments(context: ActorContext, admissionId: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').read(context, admissionId)
  }

  adjustInpatientFinancial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').adjust(context, raw, idempotencyKey)
  }

  previewInpatientFinancialPayment(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').paymentPreview(context, raw, idempotencyKey)
  }

  confirmInpatientFinancialPayment(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').paymentConfirm(context, raw, idempotencyKey)
  }

  recoverInpatientFinancialPayment(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').paymentRecover(context, raw, idempotencyKey)
  }

  previewInpatientFinancialRefund(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').refundPreview(context, raw, idempotencyKey)
  }

  confirmInpatientFinancialRefund(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').refundConfirm(context, raw, idempotencyKey)
  }

  recoverInpatientFinancialRefund(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientFinancialAdjustments, 'inpatientFinancialAdjustments').refundRecover(context, raw, idempotencyKey)
  }

  cancelInpatientFinancialInsurance(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientInsuranceAdjustments, 'inpatientInsuranceAdjustments').cancel(context, raw, idempotencyKey)
  }

  previewInpatientFinancialInsurance(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientInsuranceAdjustments, 'inpatientInsuranceAdjustments').preview(context, raw, idempotencyKey)
  }

  confirmInpatientFinancialInsurance(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientInsuranceAdjustments, 'inpatientInsuranceAdjustments').confirm(context, raw, idempotencyKey)
  }

  // ── Inpatient material estimates, plans, reservations & cost projections ────

  listMaterialEstimates(context: ActorContext, admissionId: string) {
    return this.#require(this.#materialEstimates, 'materialEstimates').list(context, admissionId)
  }

  requestMaterialEstimate(context: ActorContext, raw: unknown, idempotencyKey: string, cancel = false) {
    return this.#require(this.#materialEstimates, 'materialEstimates').request(context, raw, idempotencyKey, cancel)
  }

  saveMaterialEstimate(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#materialEstimates, 'materialEstimates').save(context, raw, idempotencyKey)
  }

  confirmMaterialEstimate(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#materialEstimates, 'materialEstimates').confirm(context, raw, idempotencyKey)
  }

  refreshPendingMaterialEstimates(workspaceId?: string, epoch?: string): void {
    this.#materialEstimates?.refreshPending(workspaceId, epoch)
  }

  currentMaterialEstimate(taskId: string): BillingMaterialEstimateCurrent | undefined {
    return this.#materialEstimates?.current(taskId)
  }

  publishMaterialEstimateAnalysis(taskId: string, analysis: InpatientDrgAgentAnalysis, version: number): void {
    this.#require(this.#materialEstimates, 'materialEstimates').publish(taskId, analysis, version)
  }

  materialPlansForRequest(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage = 'primary',
  ): InpatientMaterialPlanBasis {
    return this.#require(this.#materialPlans, 'materialPlans').forRequest(context, admissionId, requestId, stage)
  }

  materialPlansForRequestFacts(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage = 'primary',
  ): InpatientMaterialPlanBasis {
    return this.#require(this.#materialPlans, 'materialPlans').forRequestFacts(context, admissionId, requestId, stage)
  }

  readPendingMaterialDrafts(
    context: ActorContext,
    admissionId: string,
    overridden?: string | { requestId: string; surgeryStage: SurgeryExecutionStage },
  ): BillingPendingMaterialDraft[] {
    return readPendingMaterialDraftsFromDeps(
      {
        repository: this.#require(this.#inpatientRepository, 'inpatientRepository'),
        inpatientContext: this.#require(this.#inpatientContext, 'inpatientContext'),
      },
      context,
      admissionId,
      overridden,
    )
  }

  reservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList {
    return this.#require(this.#materialReservations, 'materialReservations').reservations(context, admissionId)
  }

  readReservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList {
    return this.#require(this.#materialReservations, 'materialReservations').readReservations(context, admissionId)
  }

  createReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#materialReservations, 'materialReservations').createReservation(context, raw, idempotencyKey)
  }

  batchReservations(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#materialReservations, 'materialReservations').batchReservations(context, raw, idempotencyKey)
  }

  replaceReservationsInTransaction(
    context: ActorContext,
    input: InpatientMaterialReservationBatchInput,
    effects: CommandEffect[],
  ): InpatientMaterialReservationList {
    return this.#require(this.#materialReservations, 'materialReservations').replaceReservationsInTransaction(context, input, effects)
  }

  releaseReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#materialReservations, 'materialReservations').releaseReservation(context, raw, idempotencyKey)
  }

  releaseStageReservationsInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
    releaseReason: string,
    effects: CommandEffect[],
  ): void {
    this.#require(this.#materialReservations, 'materialReservations').releaseStageReservationsInTransaction(
      context,
      admissionId,
      requestId,
      stage,
      releaseReason,
      effects,
    )
  }

  listReservationDependencyRows(context: RepositoryContext, admissionId: string): BillingReservationDependencyRow[] {
    return this.#require(this.#materialReservations, 'materialReservations').listDependencyRows(context, admissionId)
  }

  costProjection(
    context: ActorContext,
    admissionId: string,
    draft?: InpatientDrgSimulationInput,
    planned?: BillingPlannedMaterialInput,
    loaded?: { facts: BillingInpatientOrderFacts; surgery: InpatientSurgeryView },
  ): BillingCostProjectionResult {
    return this.#require(this.#materialReservations, 'materialReservations').costProjection(context, admissionId, draft, planned, loaded)
  }

  readInpatientCosts(
    context: ActorContext,
    admissionId: string,
    planned?: BillingPlannedMaterialInput,
    evaluated?: InpatientDrgSimulation | null,
  ): InpatientCosts {
    return readInpatientCostsFromDeps(
      {
        repository: this.#require(this.#inpatientRepository, 'inpatientRepository'),
        inpatientContext: this.#require(this.#inpatientContext, 'inpatientContext'),
        reservations: this.#require(this.#materialReservations, 'materialReservations'),
        materialPlans: this.#require(this.#materialPlans, 'materialPlans'),
        getDrgReadPort: () => this.#drgReadPort,
      },
      context,
      admissionId,
      planned,
      evaluated,
    )
  }

  assertInpatientCostExplanation(
    explanation: string | null,
    costs?: InpatientCosts | null,
    usage: ReadonlyArray<Pick<InpatientSurgeryUsage, 'usedFen' | 'additionalFen'>> = [],
    equivalentAmounts: readonly number[] = [],
  ): void {
    assertInpatientCostExplanation(explanation, costs, usage, equivalentAmounts)
  }

  readInpatientSurgeryUsage(context: ActorContext, admissionId: string): InpatientSurgeryUsage[] {
    return readInpatientSurgeryUsageFromDeps(
      {
        inpatientContext: this.#require(this.#inpatientContext, 'inpatientContext'),
        materialPlans: this.#require(this.#materialPlans, 'materialPlans'),
      },
      context,
      admissionId,
    )
  }

  // ── Investigation & diagnostic billing (consumed by diagnostics via ports.ts) ─

  priceForLaboratory(service: LaboratoryServiceSnapshot): OutpatientInvestigationPrice | undefined {
    return laboratoryOutpatientPrice(service)
  }

  priceForPublishedLaboratory(item: { id: string; version: number; priceFen: number }): OutpatientInvestigationPrice | undefined {
    return item.priceFen <= 0
      ? undefined
      : {
          ...syntheticOutpatientInvestigationPrice(item.id, item.priceFen, '项目'),
          version: item.version,
          source: 'published-synthetic-laboratory-price',
        }
  }

  priceForService(category: 'imaging' | 'pathology' | 'examination', serviceId: string): OutpatientInvestigationPrice | undefined {
    return serviceOutpatientPrice(category, serviceId)
  }

  issueOutpatientInvestigation(
    transaction: CommandTransaction,
    context: ActorContext,
    input: {
      requestId: string
      serviceRequestId: string
      caseId: string
      category: InvestigationCategory
      descriptionZh: string
      descriptionEn: string
      price: OutpatientInvestigationPrice | undefined
      coverageJson?: string | null | undefined
      now: string
    },
  ) {
    return this.#require(this.#outpatientInvestigationBilling, 'outpatientInvestigationBilling').issue(transaction, context, input)
  }

  readOutpatientInvestigation(context: ActorContext, requestId: string) {
    return this.#require(this.#outpatientInvestigationBilling, 'outpatientInvestigationBilling').read(context, requestId)
  }

  assertAndReleaseOutpatientInvestigation(context: ActorContext, requestId: string, now: string): void {
    this.#require(this.#outpatientInvestigationBilling, 'outpatientInvestigationBilling').assertAndRelease(context, requestId, now)
  }

  assertReleasedOutpatientInvestigation(context: ActorContext, requestId: string): void {
    this.#require(this.#outpatientInvestigationBilling, 'outpatientInvestigationBilling').assertReleased(context, requestId)
  }

  cancelOutpatientInvestigation(
    transaction: CommandTransaction,
    context: ActorContext,
    requestId: string,
    now: string,
    reasonCode: string,
  ): CommandEffect[] {
    return this.#require(this.#outpatientInvestigationBilling, 'outpatientInvestigationBilling').cancel(
      transaction,
      context,
      requestId,
      now,
      reasonCode,
    )
  }

  recordLegacyOutpatientLaboratoryCharge(
    context: ActorContext,
    input: {
      chargeId: string
      caseId: string
      accountId: string
      chargeItemId: string
      sourceReference: string
      descriptionZh: string
      descriptionEn: string
      unitPriceFen: number
      totalFen: number
      createdAt: string
      coverageJson: string | null
    },
  ): void {
    this.#require(this.#billingRepository, 'billingRepository').insertChargeRecord(context, {
      ...input,
      category: 'laboratory',
    })
  }

  recordInpatientInvestigationCharge(
    _transaction: CommandTransaction,
    context: ActorContext,
    input: {
      admissionId: string
      organizationId: string
      kind: 'laboratory' | 'imaging' | 'examination'
      sourceId: string
      serviceDate: string
      amountFen: number
      virtualTime: string
      label: string
      coverageJson?: string | null | undefined
    },
    effects: CommandEffect[],
  ): boolean {
    return this.#require(this.#inpatientBilling, 'inpatientBilling').record(context, input, effects)
  }

  // ── Pharmacy & clinical order billing (consumed by pharmacy via ports.ts) ───

  recordOutpatientPrescriptionCharge(
    context: ActorContext,
    input: {
      chargeId: string
      caseId: string
      accountId: string
      chargeItemId: string
      sourceReference: string
      quantity: number
      unitPriceFen: number
      totalFen: number
      createdAt: string
      prescriptionNumber?: string | undefined
      batchSequence?: number | undefined
      batchTotal?: number | undefined
    },
  ): void {
    const batchSuffixZh = input.batchTotal !== undefined && input.batchTotal > 1 && input.batchSequence !== undefined
      ? `（${input.batchSequence}/${input.batchTotal}）`
      : ''
    const batchSuffixEn = input.batchTotal !== undefined && input.batchTotal > 1 && input.batchSequence !== undefined
      ? ` (${input.batchSequence}/${input.batchTotal})`
      : ''
    const descriptionZh = input.prescriptionNumber !== undefined
      ? `门诊药品 · ${input.prescriptionNumber}${batchSuffixZh}`
      : '门诊药品'
    const descriptionEn = input.prescriptionNumber !== undefined
      ? `Outpatient medication · ${input.prescriptionNumber}${batchSuffixEn}`
      : 'Outpatient medication'
    this.#require(this.#billingRepository, 'billingRepository').insertChargeRecord(context, {
      ...input,
      category: 'medication',
      descriptionZh,
      descriptionEn,
      coverageJson: null,
    })
  }

  prescriptionHasUnsettledFunds(context: ActorContext, prescriptionId: string): boolean {
    const repository = this.#require(this.#billingRepository, 'billingRepository')
    const charges = repository.listChargesBySourceReference(context, `Prescription/${prescriptionId}`)
    const firstCharge = charges[0]
    if (firstCharge === undefined) return false
    const allocated = readOutpatientInsuranceAllocationsFromRepository(repository, context, firstCharge.case_id)
    return charges.some(charge => {
      const balance = repository.readOutpatientChargeBalance(context, charge.charge_item_id)
      const amountFen = charge.total_fen - repository.sumFinancialChargeAdjustments(context, charge.charge_item_id)
      return balance.unresolved > 0
        || allocated.has(`ChargeItem/${charge.charge_item_id}`)
        || (balance.paidFen > 0 && balance.paidFen < amountFen)
    })
  }

  recordInpatientOrderCharge(
    context: ActorContext,
    input: {
      admissionId: string
      organizationId: string
      kind: 'medication' | 'service'
      sourceId: string
      serviceDate: string
      amountFen: number
      virtualTime: string
      label: string
      coverageJson?: string | null | undefined
    },
    effects: CommandEffect[],
  ): boolean {
    return this.#require(this.#inpatientBilling, 'inpatientBilling').record(context, input, effects)
  }

  readInpatientChargeFacts(context: RepositoryContext, admissionId: string) {
    return this.#require(this.#inpatientBilling, 'inpatientBilling').readChargeFacts(context, admissionId)
  }

  reverseInpatientCharge(
    context: ActorContext,
    input: {
      admissionId: string
      chargeId: string
      expectedChargeVersion: number
      reason: string
      serviceDate: string
      virtualTime: string
    },
    effects: CommandEffect[],
  ): string {
    return this.#require(this.#inpatientBilling, 'inpatientBilling').reverse(context, input, effects)
  }

  // ── Outpatient registration & readiness billing (consumed by outpatient) ────

  recordOutpatientRegistrationCharge(
    context: ActorContext,
    input: {
      chargeId: string
      caseId: string
      accountId: string
      chargeItemId: string
      sourceReference: string
      descriptionZh: string
      descriptionEn: string
      unitPriceFen: number
      totalFen: number
      createdAt: string
      coverageJson?: string | null | undefined
    },
  ): void {
    this.#require(this.#billingRepository, 'billingRepository').insertChargeRecord(context, {
      ...input,
      category: 'registration',
      coverageJson: input.coverageJson ?? null,
    })
  }

  hasBillableNonRegistrationCharge(context: RepositoryContext, caseId: string): boolean {
    return this.#require(this.#billingRepository, 'billingRepository').hasBillableNonRegistrationCharge(context, caseId)
  }

  hasPendingCancellationRefunds(context: ActorContext): boolean {
    return this.#require(this.#outpatientInvestigationBilling, 'outpatientInvestigationBilling').hasPendingCancellationRefunds(context)
  }

  unpaidInvestigationIds(context: RepositoryContext, requestIds: readonly string[]) {
    return this.#require(this.#outpatientInvestigationBilling, 'outpatientInvestigationBilling').unpaidInvestigationIds(context, requestIds)
  }

  listInsuredPatientIds(context: RepositoryContext, patientIds: readonly string[]): ReadonlySet<string> {
    return this.#require(this.#billingRepository, 'billingRepository').listInsuredPatientIds(context, patientIds)
  }

  // ── Inpatient charges, settlements, deposits & surgery material reservation lifecycle ─

  readInpatientCharges(context: ActorContext, admissionId: string) {
    return this.#require(this.#inpatientBilling, 'inpatientBilling').readCharges(context, admissionId)
  }

  reverseInpatientChargeCommand(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#require(this.#inpatientBilling, 'inpatientBilling').reverseChargeCommand(context, raw, idempotencyKey)
  }

  recordInpatientCharge(
    context: ActorContext,
    input: {
      admissionId: string
      organizationId: string
      kind: 'bed' | 'medication' | 'service' | 'surgery' | 'material' | 'laboratory' | 'imaging' | 'examination'
      sourceId: string
      serviceDate: string
      amountFen: number
      virtualTime: string
      label: string
      coverageJson?: string | null | undefined
    },
    effects: CommandEffect[],
  ): boolean {
    return this.#require(this.#inpatientBilling, 'inpatientBilling').record(context, input, effects)
  }

  sumInpatientChargesFen(context: RepositoryContext, admissionId: string): number {
    return this.#require(this.#inpatientRepository, 'inpatientRepository').sumInpatientChargesFen(context, admissionId)
  }

  sumInpatientDepositsFen(context: RepositoryContext, admissionId: string): number {
    return this.#require(this.#inpatientRepository, 'inpatientRepository').sumInpatientDepositsFen(context, admissionId)
  }

  listInpatientChargeLookupByKind(
    context: RepositoryContext,
    admissionId: string,
    kind: 'material' | 'medication' | 'service',
  ) {
    return this.#require(this.#inpatientRepository, 'inpatientRepository').listInpatientChargeLookupByKind(context, admissionId, kind)
  }

  findInpatientChargeReversalId(
    context: RepositoryContext,
    admissionId: string,
    originalChargeId: string,
  ): string | undefined {
    return this.#require(this.#inpatientRepository, 'inpatientRepository').findInpatientChargeReversalId(context, admissionId, originalChargeId)
  }

  recordInpatientRegistrationDeposit(context: ActorContext, admissionId: string, amountFen: number): string {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').recordRegistrationDeposit(context, admissionId, amountFen)
  }

  readInpatientOutstandingFen(context: ActorContext, admissionId: string): number | null {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').outstandingFen(context, admissionId)
  }

  readInpatientFundingFingerprint(context: ActorContext, admissionId: string): string | undefined {
    return this.#require(this.#inpatientPayments, 'inpatientPayments').fundingFingerprint(context, admissionId)
  }

  readInpatientSettlementLedger(context: RepositoryContext, admissionId: string) {
    const repo = this.#require(this.#inpatientRepository, 'inpatientRepository')
    return {
      deposits: repo.listInpatientDepositRows(context, admissionId),
      settlementTransactions: repo.listInpatientSettlementTransactionRows(context, admissionId),
      supplementRefunds: repo.listInpatientSupplementRefundRows(context, admissionId),
      settlementRow: repo.findInpatientSettlementRow(context, admissionId),
    }
  }

  listInpatientSettlementRawRows(context: RepositoryContext, admissionId: string) {
    return this.#require(this.#inpatientRepository, 'inpatientRepository').listInpatientSettlementRawRows(context, admissionId)
  }

  readCurrentInpatientInsuranceAllocation(context: ActorContext, admissionId: string) {
    const target = { kind: 'inpatient' as const, id: admissionId }
    const active = this.#insurance.validAllocation(context, target)
    if (active === undefined) {
      return { allocation: undefined, stale: false }
    }
    const source = this.#insurance.options.readSource(context, target)
    const fingerprint = createHash('sha256').update(JSON.stringify(source)).digest('hex')
    return {
      allocation: active,
      stale: fingerprint !== active.sourceFingerprint,
    }
  }

  prepareInpatientFirstSettlement(context: ActorContext, admissionId: string): void {
    this.#require(this.#inpatientPayments, 'inpatientPayments').prepareFirstSettlement(context, admissionId)
  }

  commitInpatientFirstSettlementLedger(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly settlementId: string
      readonly previewJson: string
      readonly settledAt: string
    },
    effects: CommandEffect[],
  ): void {
    const repo = this.#require(this.#inpatientRepository, 'inpatientRepository')
    const payments = this.#require(this.#inpatientPayments, 'inpatientPayments')
    repo.insertInpatientSettlement(context, input)
    effects.push({ kind: 'created', reference: `InpatientSettlement/${input.settlementId}`, versionId: '1' })
    const funding = payments.read(context, input.admissionId)
    for (const payment of funding.payments.filter(item => item.kind === 'supplement' && item.outcome === 'success')) {
      repo.insertInpatientSettlementTransaction(context, {
        transactionId: payment.paymentId,
        admissionId: input.admissionId,
        settlementId: input.settlementId,
        kind: 'supplement',
        amountFen: payment.amountFen,
        sourceDepositId: null,
        virtualTime: payment.createdAt,
      })
      effects.push({ kind: 'created', reference: `InpatientSettlementTransaction/${payment.paymentId}`, versionId: '1' })
    }
    for (const refund of funding.refunds.filter(item => item.outcome === 'success')) {
      if (refund.sourceKind === 'inpatient-deposit') {
        repo.insertInpatientSettlementTransaction(context, {
          transactionId: refund.refundId,
          admissionId: input.admissionId,
          settlementId: input.settlementId,
          kind: 'refund',
          amountFen: -refund.amountFen,
          sourceDepositId: refund.sourceId,
          virtualTime: refund.createdAt,
        })
      } else {
        repo.insertInpatientSupplementRefund(context, {
          refundId: refund.refundId,
          admissionId: input.admissionId,
          settlementId: input.settlementId,
          sourcePaymentId: refund.sourceId,
          amountFen: -refund.amountFen,
          virtualTime: refund.createdAt,
        })
      }
      effects.push({ kind: 'created', reference: `InpatientSettlementTransaction/${refund.refundId}`, versionId: '1' })
    }
  }

  releaseRequestReservationsInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    releaseReason: string,
    effects: CommandEffect[],
  ): void {
    const repo = this.#require(this.#inpatientRepository, 'inpatientRepository')
    const active = repo.listActiveRequestReservations(context, admissionId, requestId)
    for (const reservation of active) {
      repo.releaseMaterialReservationVersioned(context, reservation.reservation_id, reservation.version, releaseReason)
      effects.push({
        kind: 'updated',
        reference: `InpatientMaterialReservation/${reservation.reservation_id}`,
        versionId: String(reservation.version + 1),
      })
    }
  }

  listActiveStageReservationQuantities(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ) {
    return this.#require(this.#inpatientRepository, 'inpatientRepository')
      .listActiveStageReservationQuantities(context, admissionId, requestId, stage)
  }

  findInpatientMaterialReservation(
    context: RepositoryContext,
    admissionId: string,
    reservationId: string,
  ) {
    return this.#require(this.#inpatientRepository, 'inpatientRepository')
      .findMaterialReservation(context, admissionId, reservationId)
  }

  findInpatientMaterialReservationById(
    context: RepositoryContext,
    reservationId: string,
  ) {
    return this.#require(this.#inpatientRepository, 'inpatientRepository')
      .findMaterialReservationById(context, reservationId)
  }

  listInpatientMaterialReservationSnapshots(
    context: RepositoryContext,
    admissionId: string,
  ) {
    return this.#require(this.#inpatientRepository, 'inpatientRepository')
      .listMaterialReservationSnapshots(context, admissionId)
  }

  consumeInpatientMaterialReservation(
    context: RepositoryContext,
    input: {
      readonly reservationId: string
      readonly expectedVersion: number
      readonly consumedQuantity: number
      readonly status: string
      readonly materialUseId: string | null
    },
    effects: CommandEffect[],
  ): void {
    this.#require(this.#inpatientRepository, 'inpatientRepository')
      .consumeMaterialReservationVersioned(context, input)
    effects.push({
      kind: 'updated',
      reference: `InpatientMaterialReservation/${input.reservationId}`,
      versionId: String(input.expectedVersion + 1),
    })
  }

  restoreInpatientMaterialReservation(
    context: RepositoryContext,
    input: {
      readonly reservationId: string
      readonly expectedVersion: number
      readonly quantity: number
      readonly released: boolean
      readonly fallbackReleaseReason: string
    },
    effects: CommandEffect[],
  ): void {
    this.#require(this.#inpatientRepository, 'inpatientRepository')
      .restoreMaterialReservationVersioned(context, input)
    effects.push({
      kind: 'updated',
      reference: `InpatientMaterialReservation/${input.reservationId}`,
      versionId: String(input.expectedVersion + 1),
    })
  }

  finalizeInpatientMaterialReservation(
    context: RepositoryContext,
    input: {
      readonly reservationId: string
      readonly expectedVersion: number
      readonly releaseReason: string
    },
    effects: CommandEffect[],
  ): void {
    this.#require(this.#inpatientRepository, 'inpatientRepository')
      .finalizeMaterialReservationVersioned(context, input)
    effects.push({
      kind: 'updated',
      reference: `InpatientMaterialReservation/${input.reservationId}`,
      versionId: String(input.expectedVersion + 1),
    })
  }

  triggerAutomaticMaterialEstimate(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    transaction: CommandTransaction,
    stage: SurgeryExecutionStage = 'primary',
  ): void {
    this.#require(this.#materialEstimates, 'materialEstimates').automatic(context, admissionId, requestId, transaction, stage)
  }

  cancelStageMaterialEstimateInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
    effects: CommandEffect[],
  ): void {
    this.#require(this.#materialEstimates, 'materialEstimates').cancelStageInTransaction(context, admissionId, requestId, stage, effects)
  }
}
