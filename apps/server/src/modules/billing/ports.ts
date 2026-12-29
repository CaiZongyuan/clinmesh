import type { DrgGroupingResult } from '@clinmesh/contracts/drg'
import type {
  billingCaseSchema,
  LaboratoryServiceSnapshot,
  multiChargePaymentPreviewInputSchema,
  multiChargePaymentPreviewResponseSchema,
  multiChargePaymentResponseSchema,
  outpatientInvestigationBillingSchema,
  OutpatientInvestigationPrice,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  paymentSimulatorRuleSchema,
  paymentTendersSchema,
} from '@clinmesh/contracts/his'
import type {
  inpatientChargeSchema,
  inpatientChargesResponseSchema,
  inpatientChargesSchema,
  inpatientDiagnosisSchema,
  inpatientDispenseSchema,
  inpatientExecutionSchema,
  inpatientOrderSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import type {
  inpatientPaymentPreviewResponseSchema,
  inpatientPaymentResponseSchema,
  inpatientPaymentsSchema,
  inpatientRefundPreviewResponseSchema,
  inpatientSettlementPreviewSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import type {
  inpatientDrgAgentAnalysisSchema,
  inpatientDrgAgentPlanSchema,
  inpatientDrgAgentStageSchema,
} from '@clinmesh/contracts/inpatient-drg-agent'
import type {
  InpatientCosts,
  InpatientDrgSimulation,
  InpatientDrgSimulationInput,
  InpatientMaterialReservationBatchInput,
  InpatientMaterialReservationList,
  InpatientSurgeryUsage,
} from '@clinmesh/contracts/inpatient-drg-simulation'
import type {
  inpatientFinancialRefundPreviewResponseSchema,
  inpatientFinancialResponseSchema,
  inpatientFinancialSchema,
} from '@clinmesh/contracts/inpatient-finance'
import type { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import type {
  InpatientMaterialEstimate,
  inpatientMaterialEstimateDraftSchema,
  inpatientMaterialEstimatesSchema,
} from '@clinmesh/contracts/inpatient-material-estimate'
import type { InpatientMaterialPlanBasis } from '@clinmesh/contracts/inpatient-material-plan'
import type {
  InpatientPciSelection,
  inpatientPciSelectionConfirmationSchema,
} from '@clinmesh/contracts/inpatient-pci-selection'
import type {
  inpatientMaterialItemSchema,
  inpatientSurgeryCatalogSchema,
  inpatientSurgerySchema,
  SurgeryExecutionStage,
} from '@clinmesh/contracts/inpatient-surgery'
import type {
  InsuranceTarget,
  insurancePreviewSchema,
  insuranceResponseSchema,
  insuranceSettlementSchema,
  insuranceStateSchema,
} from '@clinmesh/contracts/insurance'
import type { medicationFrequencySchema } from '@clinmesh/contracts/medication-safety'
import type {
  chargeAdjustmentResponseSchema,
  refundCaseSchema,
  refundPreviewResponseSchema,
  refundResponseSchema,
} from '@clinmesh/contracts/refunds'
import type { z } from 'zod'
import {
  createInTransactionHookToken,
  createPortToken,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { MaterialEstimateBasis } from './domain/inpatient-cost-helpers.ts'
import type { InvestigationCategory } from './domain/investigation-pricing.ts'
import type { PaymentChannelOutcome } from './domain/payment-channel-plan.ts'

export {
  materialEstimateBasisSchema,
  validateInpatientCostExplanation,
  type MaterialEstimateBasis,
} from './domain/inpatient-cost-helpers.ts'
export {
  CLASS_A_COVERAGE,
  CLASS_B_10_COVERAGE,
  CLASS_B_15_COVERAGE,
  CLASS_B_20_COVERAGE,
  CLASS_C_COVERAGE,
  buildFrozenCatalogCoverage,
  freezeCatalogCoverageJson,
  frozenCatalogCoverageSchema,
  readConfigInsuranceCoverage,
  type FrozenCatalogCoverage,
} from './domain/catalog-insurance-coverage.ts'
export {
  laboratoryOutpatientPrice,
  serviceOutpatientPrice,
  syntheticOutpatientInvestigationPrice,
  type InvestigationCategory,
} from './domain/investigation-pricing.ts'

export type BillingErrorStatus = 400 | 403 | 404 | 409 | 503

export class BillingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: BillingErrorStatus = 409,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'BillingError'
  }
}

export class InsuranceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'InsuranceError'
  }
}

export interface DomainCodedError extends Error {
  readonly code: string
  readonly status: number
  readonly reason?: string
}

const DOMAIN_CODED_ERROR_NAMES = new Set([
  'BillingError',
  'IdentityError',
  'InsuranceError',
  'DrgCnError',
  'InpatientError',
])

export function isDomainCodedError(error: unknown): error is DomainCodedError {
  if (!(error instanceof Error)) return false
  if (!DOMAIN_CODED_ERROR_NAMES.has(error.name)) return false
  const candidate = error as Partial<DomainCodedError>
  return typeof candidate.code === 'string' && typeof candidate.status === 'number'
}

export type InpatientChargeRecord = z.infer<typeof inpatientChargeSchema>
export type InpatientOrderRecord = z.infer<typeof inpatientOrderSchema>
export type InpatientExecutionRecord = z.infer<typeof inpatientExecutionSchema>
export type InpatientDispenseRecord = z.infer<typeof inpatientDispenseSchema>
export type InpatientDiagnosisRecord = z.infer<typeof inpatientDiagnosisSchema>
export type InpatientInvestigationsRecord = z.infer<typeof inpatientInvestigationsSchema>
export type InpatientSurgeryView = z.infer<typeof inpatientSurgerySchema>
export type InpatientSurgeryCatalogView = z.infer<typeof inpatientSurgeryCatalogSchema>
export type InpatientSettlementSnapshot = z.infer<typeof inpatientSettlementPreviewSchema>
export type InpatientPciSelectionConfirmation = z.infer<typeof inpatientPciSelectionConfirmationSchema>
export type InpatientMaterialItem = z.infer<typeof inpatientMaterialItemSchema>
export type InpatientMaterialEstimateDraft = z.infer<typeof inpatientMaterialEstimateDraftSchema>
export type InpatientDrgAgentAnalysis = z.infer<typeof inpatientDrgAgentAnalysisSchema>
export type InpatientDrgAgentPlan = z.infer<typeof inpatientDrgAgentPlanSchema>
export type InpatientDrgAgentStage = z.infer<typeof inpatientDrgAgentStageSchema>

export interface BillingSimulatorPort {
  readPaymentSimulatorRule(
    context: RepositoryContext,
    ruleCode: string,
  ): PaymentChannelOutcome | undefined
}

export interface BillingContextPort {
  virtualTime(context: RepositoryContext): string
  readScenarioRunStatus(context: ActorContext): 'active' | 'completed' | 'closed'
  assertSubjectAccess?(
    context: ActorContext,
    subject: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
    mode: 'read' | 'write',
  ): void
  readPaymentOwnerIdentity(
    context: RepositoryContext,
    ownerId: string,
  ): {
    readonly patientId: string
    readonly encounterId: string
    readonly outpatientId: string | null
  } | undefined
}

export interface BillingOutpatientPaymentSettledHookPayload {
  readonly context: ActorContext
  readonly caseId: string
  readonly category: 'laboratory' | 'medication'
  readonly nextStatus: 'awaiting-lis' | 'awaiting-dispense'
  readonly updatedAt: string
  readonly prescriptionId: string | null
  readonly chargeItemId: string
}

export const BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK = createInTransactionHookToken<BillingOutpatientPaymentSettledHookPayload>(
  'billing.outpatient-payment.settled',
  {
    publisherModuleId: 'billing',
    description: '门诊检验或处方收费结清时在命令事务内同步触发的同事务钩子，由门诊与药房各自推进自有状态',
  },
)

export interface BillingOutpatientCaseBinding {
  readonly caseId: string
  readonly patientId: string
  readonly accountId: string
  readonly encounterId: string
  readonly status: string
  readonly scenarioRunId: string
  readonly prescriptionId?: string | null
  readonly serviceRequestId?: string | null
}

export interface BillingPrescriptionItemRow {
  readonly medicationRequestId: string
  readonly medicationId: string
  readonly medicationSnapshotJson: string
  readonly quantity: number
  readonly unitPriceFen: number | null
  readonly coverageJson: string | null
}

export interface BillingPrescriptionChargeLine {
  readonly descriptionEn: string
  readonly descriptionZh: string
  readonly quantity: number
  readonly sourceReference: string
  readonly subtotalFen: number
  readonly unitPriceFen: number
}

export interface BillingOutpatientContextPort {
  readCaseBinding(
    context: RepositoryContext,
    caseId: string,
  ): BillingOutpatientCaseBinding | undefined
  readCaseBindingsByIds?(
    context: RepositoryContext,
    caseIds: readonly string[],
  ): Map<string, BillingOutpatientCaseBinding>
  listArchivedCaseIds?(context: ActorContext): readonly string[]
  listCaseIdsForScenarioRun(context: ActorContext): string[]
  readInvestigationRequestState(
    context: RepositoryContext,
    requestId: string,
  ): {
    readonly status: 'issued' | 'accepted' | 'in-progress' | 'generation-failed' | 'reported' | 'acknowledged' | 'cancelled'
    readonly requestKind: 'laboratory' | 'imaging' | 'pathology' | 'examination'
  } | undefined
  readInvestigationRequestAdmissionId(
    context: RepositoryContext,
    requestId: string,
  ): string | null | undefined
  listCancelledInvestigationRequestIds(context: RepositoryContext): Set<string>
  listPrescriptionItems(
    context: RepositoryContext,
    prescriptionId: string,
  ): BillingPrescriptionItemRow[]
  listInactivePrescriptionIds(context: RepositoryContext): Set<string>
  readPrescriptionPaymentState?(
    context: RepositoryContext,
    prescriptionId: string,
  ): { readonly status: string; readonly withdrawn: boolean } | undefined
  listPrescriptionChargeLines?(
    context: RepositoryContext,
    prescriptionId: string,
  ): BillingPrescriptionChargeLine[]
}

export interface BillingAdmissionBinding {
  readonly id: string
  readonly patientId: string
  readonly organizationId: string
  readonly status: 'registered' | 'admitted' | 'discharge-pending' | 'departed' | 'cleared'
  readonly financialStatus: 'open' | 'settled'
  readonly recordStatus: 'open' | 'submitted' | 'reviewed' | 'archived'
}

export interface BillingPendingOrderRow {
  readonly orderId: string
  readonly kind: string
  readonly display: string
  readonly duration: string
  readonly frequencyCode: z.infer<typeof medicationFrequencySchema>
  readonly doseQuantity: number
  readonly priceFen: number
  readonly pendingExecutions: number
}

export interface BillingInpatientOrderFacts {
  readonly orders: InpatientOrderRecord[]
  readonly executions: InpatientExecutionRecord[]
  readonly dispenses: InpatientDispenseRecord[]
  readonly charges: InpatientChargeRecord[]
}

export interface BillingInpatientChargeFacts {
  readonly charges: InpatientChargeRecord[]
  readonly chargesFen: number
}

export interface BillingInpatientOrdersCatalog {
  readonly medications: ReadonlyArray<{ readonly id: string; readonly version: number; readonly display: string; readonly priceFen: number }>
  readonly services: ReadonlyArray<{ readonly id: string; readonly version: number; readonly display: string; readonly priceFen: number }>
}

export interface BillingSurgeryRequestState {
  readonly requestId: string
  readonly version: number
  readonly status: string
  readonly adHocPciJson: string | null
  readonly standbyAdHocPci: number
}

export interface BillingInpatientContextPort {
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  assertAdmitted(context: ActorContext, admissionId: string): BillingAdmissionBinding
  admissionBinding(
    context: ActorContext,
    admissionId: string,
    options?: { readonly allowCompletedContext?: boolean | undefined },
  ): BillingAdmissionBinding
  readAdmissionBinding(context: ActorContext, admissionId: string): BillingAdmissionBinding
  readAdmissionFinancialState(
    context: RepositoryContext,
    admissionId: string,
  ): { readonly patientId: string; readonly financialStatus: 'open' | 'settled' }
  virtualTime(context: ActorContext): string
  readOrderFacts(context: ActorContext, admissionId: string): BillingInpatientOrderFacts
  readOrderChargeFacts(context: ActorContext, admissionId: string): BillingInpatientChargeFacts
  readOrderDiagnosis(context: ActorContext, admissionId: string): InpatientDiagnosisRecord
  readOrdersCatalog(context: ActorContext): BillingInpatientOrdersCatalog
  listPendingOrders(context: RepositoryContext, admissionId: string): BillingPendingOrderRow[]
  readInvestigations(context: ActorContext, admissionId: string): InpatientInvestigationsRecord
  readSurgery(context: ActorContext, admissionId: string): InpatientSurgeryView
  readSurgeryCatalog(context: ActorContext): InpatientSurgeryCatalogView
  listSurgeryRequests(context: RepositoryContext, admissionId: string): BillingSurgeryRequestState[]
  readSurgeryRequest(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
  ): BillingSurgeryRequestState | undefined
  hasSurgeryExecutionForStage(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ): boolean
  findUsedMaterialSnapshots(
    context: RepositoryContext,
    admissionId: string,
    materialUseId: string | null,
    reservationId: string,
  ): string[]
  readPciSelection(
    context: ActorContext,
    admissionId: string,
    requestId?: string,
    mode?: 'confirmation',
  ): InpatientPciSelection
  confirmPciSelectionDraftInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    materialIds: string[],
    effects: CommandEffect[],
  ): InpatientPciSelectionConfirmation | null
  readDischargeSnapshot(context: ActorContext, admissionId: string): InpatientSettlementSnapshot
}

export interface BillingModelTaskPort {
  hasPendingModelTaskStep(workspaceId: string, taskId: string): boolean
}

export type DrgAgentAnalysisStatus = 'queued' | 'running' | 'succeeded' | 'stale' | 'blocked' | 'unknown' | 'failed'

export interface DrgAgentAnalysisRow {
  readonly workspace_id: string
  readonly epoch: string
  readonly analysis_id: string
  readonly task_id: string
  readonly admission_id: string
  readonly revision: number
  readonly task_version: number
  readonly basis_fingerprint: string
  readonly stage: InpatientDrgAgentStage
  readonly status: DrgAgentAnalysisStatus
  readonly input_json: string
  readonly result_json: string | null
  readonly error_code: string | null
  readonly created_at: string
}

export interface BillingPlannedMaterialInput {
  readonly requestId: string
  readonly surgeryStage?: SurgeryExecutionStage
  readonly items: Array<{
    readonly materialId: string
    readonly catalogVersion: number
    readonly quantity: number
    readonly unitPriceFen: number
    readonly display: string
  }>
  readonly incomplete?: boolean
}

export interface BillingCostProjectionResult {
  readonly formal: InpatientDrgSimulation['formal']
  readonly committed: InpatientDrgSimulation['committed']
  readonly reserved: InpatientDrgSimulation['reserved']
  readonly draft: InpatientDrgSimulation['draft']
  readonly coverage: InpatientDrgSimulation['coverage']
}

export interface BillingReservationDependencyRow {
  readonly reservation_id: string
  readonly status: string
  readonly quantity: number
  readonly consumed_quantity: number
  readonly version: number
}

export interface BillingMaterialEstimateBasisResult {
  readonly materialDraftDeltaFen: number | null
  readonly materialDraftReservationBasis: Array<[string, number, number]> | null
  readonly input: {
    readonly equivalentSuggestions: InpatientMaterialEstimate['equivalentSuggestions']
    readonly selection: Omit<InpatientPciSelection, 'history'>
    readonly surgery: Omit<InpatientSurgeryView, 'virtualTime' | 'encounterVersion' | 'requests'> & {
      readonly requests: Array<
        Omit<InpatientSurgeryView['requests'][number], 'preopOrderPolicy'>
        & { readonly preopOrderPolicy?: InpatientSurgeryView['requests'][number]['preopOrderPolicy'] | undefined }
      >
    }
    readonly rulesFingerprint: string
    readonly stage: 'preoperative'
    readonly remaining: Array<{ materialId: string; quantity: number }>
    readonly estimate: MaterialEstimateBasis
    readonly costs: InpatientCosts
  }
  readonly missing: string[]
  readonly fingerprint: string
  readonly request: InpatientSurgeryView['requests'][number]
  readonly candidates: InpatientMaterialEstimate['candidates']
}

export interface BillingMaterialEstimateCurrent extends BillingMaterialEstimateBasisResult {
  readonly context: ActorContext
  readonly task: {
    readonly id: string
    readonly admissionId: string
    readonly version: number
  }
  readonly errorCode: null
}

/**
 * Optional read/enqueue bridge injected by `drg-cn` when enabled.
 * `billing` has ZERO static import of `drg-cn`; when `drg-cn` is disabled,
 * this port is omitted and billing degrades cleanly to non-DRG cost projections.
 */
export interface DrgMaterialEstimateReadPort {
  simulate(
    context: ActorContext,
    admissionId: string,
    draft: InpatientDrgSimulationInput | undefined,
  ): InpatientDrgSimulation | null
  paymentReference(result: DrgGroupingResult): InpatientDrgSimulation['paymentReference']
  readAnalyses(workspaceId: string, epoch: string, taskId: string): DrgAgentAnalysisRow[]
  enqueueEstimate(basis: BillingMaterialEstimateCurrent, transaction?: CommandTransaction): void
  readPrePlansForRequestFacts(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
  ): InpatientDrgAgentPlan[]
}

export interface BillingOutpatientPaymentsPort {
  billingCase(input: {
    context: ActorContext
    caseId: string
    page: number
    pageSize: number
  }): z.infer<typeof billingCaseSchema>
  billingQueue(input: {
    category: 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication'
    context: ActorContext
    page: number
    pageSize: number
    status: 'ambiguous' | 'declined' | 'paid' | 'pending'
  }): unknown
  previewPayment(input: {
    category: 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication'
    chargeItemId?: string | undefined
    caseId: string
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    simulatorRule: z.infer<typeof paymentSimulatorRuleSchema>
    tenders?: z.infer<typeof paymentTendersSchema> | undefined
  }): CommandResponse<z.infer<typeof paymentPreviewResponseSchema.shape.data>>
  confirmPayment(input: {
    commitToken: string
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
  }): CommandResponse<z.infer<typeof paymentResponseSchema.shape.data>>
  recoverPayment(input: {
    context: ActorContext
    expectedPaymentVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    paymentId: string
  }): CommandResponse<z.infer<typeof paymentResponseSchema.shape.data>>
  previewMultiChargePayment(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    input: z.infer<typeof multiChargePaymentPreviewInputSchema>
  }): CommandResponse<z.infer<typeof multiChargePaymentPreviewResponseSchema.shape.data>>
  confirmMultiChargePayment(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
    commitToken: string
  }): CommandResponse<z.infer<typeof multiChargePaymentResponseSchema.shape.data>>
  recoverMultiChargePayment(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    paymentId: string
    expectedPaymentVersion: number
  }): CommandResponse<z.infer<typeof multiChargePaymentResponseSchema.shape.data>>
}

export interface BillingPendingMaterialDraft {
  readonly request: InpatientSurgeryView['requests'][number]
  readonly stage: SurgeryExecutionStage
  readonly procedure: InpatientSurgeryView['requests'][number]['plannedProcedure']
  readonly draft: InpatientMaterialEstimateDraft
}

export type OutpatientInvestigationBillingView = z.infer<typeof outpatientInvestigationBillingSchema>

export interface BillingInvestigationPort {
  priceForLaboratory(service: LaboratoryServiceSnapshot): OutpatientInvestigationPrice | undefined
  priceForPublishedLaboratory(item: { id: string; version: number; priceFen: number }): OutpatientInvestigationPrice | undefined
  priceForService(category: 'imaging' | 'pathology' | 'examination', serviceId: string): OutpatientInvestigationPrice | undefined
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
  ): {
    billing: OutpatientInvestigationBillingView | undefined
    effects: CommandEffect[]
  }
  readOutpatientInvestigation(context: ActorContext, requestId: string): OutpatientInvestigationBillingView | undefined
  assertAndReleaseOutpatientInvestigation(context: ActorContext, requestId: string, now: string): void
  assertReleasedOutpatientInvestigation(context: ActorContext, requestId: string): void
  cancelOutpatientInvestigation(
    transaction: CommandTransaction,
    context: ActorContext,
    requestId: string,
    now: string,
    reasonCode: string,
  ): CommandEffect[]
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
  ): void
  recordInpatientInvestigationCharge(
    transaction: CommandTransaction,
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
  ): boolean
}

export interface BillingPharmacyPort {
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
  ): void
  prescriptionHasUnsettledFunds(context: ActorContext, prescriptionId: string): boolean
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
  ): boolean
  readInpatientChargeFacts(context: RepositoryContext, admissionId: string): BillingInpatientChargeFacts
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
  ): string
}

export interface BillingOutpatientPort {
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
  ): void
  hasBillableNonRegistrationCharge(context: RepositoryContext, caseId: string): boolean
  hasPendingCancellationRefunds(context: ActorContext): boolean
  unpaidInvestigationIds(context: RepositoryContext, requestIds: readonly string[]): ReadonlySet<string>
  listInsuredPatientIds(context: RepositoryContext, patientIds: readonly string[]): ReadonlySet<string>
}

export interface BillingPort extends BillingInvestigationPort, BillingPharmacyPort, BillingOutpatientPort {
  // Optional DRG read bridge lifecycle
  attachDrgReadPort(port: DrgMaterialEstimateReadPort): void
  detachDrgReadPort(): void
  close(): void

  // Shared insurance
  readInsuranceState(context: ActorContext, target: InsuranceTarget): z.infer<typeof insuranceStateSchema>
  previewInsurance(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof insurancePreviewSchema>>
  confirmInsurance(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof insuranceResponseSchema.shape.data>>
  cancelInsurance(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof insuranceResponseSchema.shape.data>>

  // Outpatient billing, payments & refunds
  billingCase(input: Parameters<BillingOutpatientPaymentsPort['billingCase']>[0]): z.infer<typeof billingCaseSchema>
  billingQueue(input: Parameters<BillingOutpatientPaymentsPort['billingQueue']>[0]): unknown
  previewPayment(input: Parameters<BillingOutpatientPaymentsPort['previewPayment']>[0]): ReturnType<BillingOutpatientPaymentsPort['previewPayment']>
  confirmPayment(input: Parameters<BillingOutpatientPaymentsPort['confirmPayment']>[0]): ReturnType<BillingOutpatientPaymentsPort['confirmPayment']>
  recoverPayment(input: Parameters<BillingOutpatientPaymentsPort['recoverPayment']>[0]): ReturnType<BillingOutpatientPaymentsPort['recoverPayment']>
  previewMultiChargePayment(input: Parameters<BillingOutpatientPaymentsPort['previewMultiChargePayment']>[0]): ReturnType<BillingOutpatientPaymentsPort['previewMultiChargePayment']>
  confirmMultiChargePayment(input: Parameters<BillingOutpatientPaymentsPort['confirmMultiChargePayment']>[0]): ReturnType<BillingOutpatientPaymentsPort['confirmMultiChargePayment']>
  recoverMultiChargePayment(input: Parameters<BillingOutpatientPaymentsPort['recoverMultiChargePayment']>[0]): ReturnType<BillingOutpatientPaymentsPort['recoverMultiChargePayment']>
  readOutpatientRefunds(context: ActorContext, caseId: string): z.infer<typeof refundCaseSchema>
  adjustOutpatientCharge(
    context: ActorContext,
    caseId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof chargeAdjustmentResponseSchema.shape.data>>
  previewOutpatientRefundAllocation(
    context: ActorContext,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof refundPreviewResponseSchema.shape.data>>
  previewOutpatientRefund(
    context: ActorContext,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof refundPreviewResponseSchema.shape.data>>
  confirmOutpatientRefund(
    context: ActorContext,
    previewId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof refundResponseSchema.shape.data>>
  recoverOutpatientRefund(
    context: ActorContext,
    refundId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof refundResponseSchema.shape.data>>

  // Inpatient payments & refunds
  readInpatientPayments(context: ActorContext, admissionId: string): z.infer<typeof inpatientPaymentsSchema>
  previewInpatientPayment(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientPaymentPreviewResponseSchema.shape.data>>
  confirmInpatientPayment(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientPaymentResponseSchema.shape.data>>
  recoverInpatientPayment(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientPaymentResponseSchema.shape.data>>
  previewInpatientRefund(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientRefundPreviewResponseSchema.shape.data>>
  confirmInpatientRefund(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof refundResponseSchema.shape.data>>
  recoverInpatientRefund(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof refundResponseSchema.shape.data>>

  // Inpatient post-settlement financial & insurance adjustments
  readInpatientFinancialAdjustments(context: ActorContext, admissionId: string): z.infer<typeof inpatientFinancialSchema>
  adjustInpatientFinancial(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientFinancialResponseSchema.shape.data>>
  previewInpatientFinancialPayment(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientPaymentPreviewResponseSchema.shape.data>>
  confirmInpatientFinancialPayment(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientPaymentResponseSchema.shape.data>>
  recoverInpatientFinancialPayment(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientPaymentResponseSchema.shape.data>>
  previewInpatientFinancialRefund(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientFinancialRefundPreviewResponseSchema.shape.data>>
  confirmInpatientFinancialRefund(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof refundResponseSchema.shape.data>>
  recoverInpatientFinancialRefund(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof refundResponseSchema.shape.data>>
  cancelInpatientFinancialInsurance(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientFinancialResponseSchema.shape.data>>
  previewInpatientFinancialInsurance(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof insurancePreviewSchema>>
  confirmInpatientFinancialInsurance(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<z.infer<typeof inpatientFinancialResponseSchema.shape.data>>

  // Inpatient material estimates, plans, reservations & cost projections (also consumed by drg-cn via ports.ts)
  listMaterialEstimates(context: ActorContext, admissionId: string): z.infer<typeof inpatientMaterialEstimatesSchema>
  requestMaterialEstimate(context: ActorContext, raw: unknown, idempotencyKey: string, cancel?: boolean): CommandResponse<InpatientMaterialEstimate>
  saveMaterialEstimate(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialEstimate>
  confirmMaterialEstimate(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialEstimate>
  refreshPendingMaterialEstimates(workspaceId?: string, epoch?: string): void
  currentMaterialEstimate(taskId: string): BillingMaterialEstimateCurrent | undefined
  publishMaterialEstimateAnalysis(taskId: string, analysis: InpatientDrgAgentAnalysis, version: number): void
  materialPlansForRequest(context: ActorContext, admissionId: string, requestId: string, stage?: SurgeryExecutionStage): InpatientMaterialPlanBasis
  materialPlansForRequestFacts(context: RepositoryContext, admissionId: string, requestId: string, stage?: SurgeryExecutionStage): InpatientMaterialPlanBasis
  readPendingMaterialDrafts(
    context: ActorContext,
    admissionId: string,
    overridden?: string | { requestId: string; surgeryStage: SurgeryExecutionStage },
  ): BillingPendingMaterialDraft[]
  reservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList
  readReservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList
  createReservation(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialReservationList>
  batchReservations(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialReservationList>
  replaceReservationsInTransaction(
    context: ActorContext,
    input: InpatientMaterialReservationBatchInput,
    effects: CommandEffect[],
  ): InpatientMaterialReservationList
  releaseReservation(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialReservationList>
  releaseStageReservationsInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
    releaseReason: string,
    effects: CommandEffect[],
  ): void
  listReservationDependencyRows(context: RepositoryContext, admissionId: string): BillingReservationDependencyRow[]
  costProjection(
    context: ActorContext,
    admissionId: string,
    draft?: InpatientDrgSimulationInput,
    planned?: BillingPlannedMaterialInput,
    loaded?: { facts: BillingInpatientOrderFacts; surgery: InpatientSurgeryView },
  ): BillingCostProjectionResult
  readInpatientCosts(
    context: ActorContext,
    admissionId: string,
    planned?: BillingPlannedMaterialInput,
    evaluated?: InpatientDrgSimulation | null,
  ): InpatientCosts
  assertInpatientCostExplanation(
    explanation: string | null,
    costs?: InpatientCosts | null,
    usage?: ReadonlyArray<Pick<InpatientSurgeryUsage, 'usedFen' | 'additionalFen'>>,
    equivalentAmounts?: readonly number[],
  ): void
  readInpatientSurgeryUsage(context: ActorContext, admissionId: string): InpatientSurgeryUsage[]

  // Inpatient charges, settlements, deposits & surgery material reservation lifecycle (consumed by inpatient via ports.ts)
  readInpatientCharges(context: ActorContext, admissionId: string): z.infer<typeof inpatientChargesSchema>
  reverseInpatientChargeCommand(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientChargesResponseSchema.shape.data>>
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
  ): boolean
  sumInpatientChargesFen(context: RepositoryContext, admissionId: string): number
  sumInpatientDepositsFen(context: RepositoryContext, admissionId: string): number
  listInpatientChargeLookupByKind(
    context: RepositoryContext,
    admissionId: string,
    kind: 'material' | 'medication' | 'service',
  ): Array<{
    source_id: string
    charge_id: string
    version: number
    amount_fen: number
    reversal_id: string | null
  }>
  findInpatientChargeReversalId(
    context: RepositoryContext,
    admissionId: string,
    originalChargeId: string,
  ): string | undefined
  recordInpatientRegistrationDeposit(context: ActorContext, admissionId: string, amountFen: number): string
  readInpatientOutstandingFen(context: ActorContext, admissionId: string): number | null
  readInpatientFundingFingerprint(context: ActorContext, admissionId: string): string | undefined
  readInpatientSettlementLedger(context: RepositoryContext, admissionId: string): {
    readonly deposits: Array<{ transaction_id: string; amount_fen: number; virtual_time: string }>
    readonly settlementTransactions: Array<{
      transaction_id: string
      kind: 'supplement' | 'refund'
      amount_fen: number
      source_deposit_id: string | null
      virtual_time: string
    }>
    readonly supplementRefunds: Array<{
      refund_id: string
      source_payment_id: string
      amount_fen: number
      virtual_time: string
    }>
    readonly settlementRow: { settlement_id: string; preview_json: string; settled_at: string } | undefined
  }
  listInpatientSettlementRawRows(
    context: RepositoryContext,
    admissionId: string,
  ): Array<Record<string, string | number | null>>
  readCurrentInpatientInsuranceAllocation(context: ActorContext, admissionId: string): {
    readonly allocation: z.infer<typeof insuranceSettlementSchema> | undefined
    readonly stale: boolean
  }
  prepareInpatientFirstSettlement(context: ActorContext, admissionId: string): void
  commitInpatientFirstSettlementLedger(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly settlementId: string
      readonly previewJson: string
      readonly settledAt: string
    },
    effects: CommandEffect[],
  ): void
  releaseRequestReservationsInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    releaseReason: string,
    effects: CommandEffect[],
  ): void
  listActiveStageReservationQuantities(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ): Array<{ reservation_id: string; quantity: number }>
  findInpatientMaterialReservation(
    context: RepositoryContext,
    admissionId: string,
    reservationId: string,
  ): {
    reservation_id: string
    request_id: string | null
    surgery_stage: SurgeryExecutionStage
    material_id: string
    material_display: string
    catalog_version: number
    quantity: number
    price_fen: number
    status: string
    consumed_quantity: number
    version: number
    release_reason: string | null
    material_use_id: string | null
    reason: string
    created_at: string
    material_snapshot_json: string | null
  } | undefined
  findInpatientMaterialReservationById(
    context: RepositoryContext,
    reservationId: string,
  ): {
    reservation_id: string
    quantity: number
    consumed_quantity: number
    status: string
    version: number
    release_reason: string | null
  } | undefined
  listInpatientMaterialReservationSnapshots(
    context: RepositoryContext,
    admissionId: string,
  ): Array<{ reservation_id: string; material_snapshot_json: string | null }>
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
  ): void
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
  ): void
  finalizeInpatientMaterialReservation(
    context: RepositoryContext,
    input: {
      readonly reservationId: string
      readonly expectedVersion: number
      readonly releaseReason: string
    },
    effects: CommandEffect[],
  ): void
  triggerAutomaticMaterialEstimate(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    transaction: CommandTransaction,
    stage?: SurgeryExecutionStage,
  ): void
  cancelStageMaterialEstimateInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
    effects: CommandEffect[],
  ): void
}

export const BILLING_PORT = createPortToken<BillingPort>('billing.port', { owner: 'billing' })

export interface BillingOutpatientPeerPort {
  isReturnRegistration(context: RepositoryContext, patientId: string, caseId: string, encounterId: string): boolean
  readCaseBinding(context: RepositoryContext, caseId: string): BillingOutpatientCaseBinding | undefined
  readCaseBindingsByIds(context: RepositoryContext, caseIds: readonly string[]): Map<string, BillingOutpatientCaseBinding>
  listArchivedCaseIds?(context: ActorContext): readonly string[]
  listCaseIdsForScenarioRun(context: ActorContext): string[]
  completeScenarioIfReady(context: ActorContext): CommandEffect[]
}

export interface BillingDiagnosticsPeerPort {
  readPaymentOwnerIdentity(
    context: RepositoryContext,
    ownerId: string,
  ): { readonly patientId: string; readonly encounterId: string; readonly outpatientId: string | null } | undefined
  readInvestigationRequestState(
    context: RepositoryContext,
    requestId: string,
  ): {
    readonly status: 'issued' | 'accepted' | 'in-progress' | 'generation-failed' | 'reported' | 'acknowledged' | 'cancelled'
    readonly requestKind: 'laboratory' | 'imaging' | 'pathology' | 'examination'
  } | undefined
  readInvestigationRequestAdmissionId(context: RepositoryContext, requestId: string): string | null | undefined
  listCancelledInvestigationRequestIds(context: RepositoryContext): Set<string>
}

export interface BillingPharmacyPeerPort {
  listPrescriptionItems(context: RepositoryContext, prescriptionId: string): BillingPrescriptionItemRow[]
  listInactivePrescriptionIds(context: RepositoryContext): Set<string>
  readPrescriptionPaymentState(
    context: RepositoryContext,
    prescriptionId: string,
  ): { readonly status: string; readonly withdrawn: boolean } | undefined
  listPrescriptionChargeLines(context: RepositoryContext, prescriptionId: string): BillingPrescriptionChargeLine[]
}

export interface BillingScopeLookupPort {
  findChargeRecordCaseId(context: RepositoryContext, chargeItemId: string): string | undefined
  findCollectionTransactionScope(
    context: RepositoryContext,
    paymentId: string,
  ):
    | { readonly ownerKind: string; readonly ownerId: string; readonly patientId: string; readonly encounterId: string }
    | { readonly allocatedCaseId: string }
    | undefined
  findPaymentPreviewCaseId(context: RepositoryContext, previewId: string): string | undefined
  findMultiChargePaymentPreviewScope(
    context: RepositoryContext,
    previewId: string,
  ): { readonly caseId: string; readonly patientId: string; readonly encounterId: string } | undefined
  findInsuranceEventScope(
    context: RepositoryContext,
    eventId: string,
  ): { readonly patientId: string; readonly targetKind: string; readonly targetId: string } | undefined
  findOutpatientRefundPreviewScope(
    context: RepositoryContext,
    previewId: string,
  ): { readonly paymentId: string; readonly chargeItemId: string } | undefined
  findRefundTransactionScope(
    context: RepositoryContext,
    refundId: string,
  ): { readonly ownerKind: string; readonly ownerId: string; readonly sourceKind: string; readonly sourceId: string } | undefined
}

export const BILLING_OUTPATIENT_PEER_PORT = createPortToken<BillingOutpatientPeerPort>(
  'billing.outpatient-peer',
  { owner: 'billing', description: 'Consumer-defined outpatient read/status bridge implemented by outpatient' },
)

export const BILLING_DIAGNOSTICS_PEER_PORT = createPortToken<BillingDiagnosticsPeerPort>(
  'billing.diagnostics-peer',
  { owner: 'billing', description: 'Consumer-defined diagnostics read bridge implemented by diagnostics' },
)

export const BILLING_PHARMACY_PEER_PORT = createPortToken<BillingPharmacyPeerPort>(
  'billing.pharmacy-peer',
  { owner: 'billing', description: 'Consumer-defined pharmacy read/paid bridge implemented by pharmacy' },
)

export const BILLING_INPATIENT_CONTEXT_PORT = createPortToken<BillingInpatientContextPort>(
  'billing.inpatient-context',
  { owner: 'billing', description: 'Consumer-defined inpatient context bridge implemented by inpatient' },
)

export const BILLING_SIMULATOR_PORT = createPortToken<BillingSimulatorPort>(
  'billing.simulator',
  { owner: 'billing', description: 'Consumer-defined sandbox payment simulator rule port implemented by case-simulation' },
)

export const BILLING_SCOPE_LOOKUP_PORT = createPortToken<BillingScopeLookupPort>(
  'billing.scope-lookup',
  { owner: 'billing', description: 'Read-only billing scope lookups for agent-runtime patient scope guard' },
)
