import {
  CHARGE_CAPTURE_PORT,
  KERNEL_MODEL_EXECUTION_PORT,
  createDisabledPortProxy,
  PAYMENT_GATE_POLICY_PORT,
  getTableOwnership,
  getTablesByOwner,
  resolveEffectivePaymentGatePolicy,
  shouldRegisterInternalCapabilityPort,
  type ActorContext,
  type ModuleDefinition,
  type OutboxMissingConsumerPolicy,
} from '../../kernel/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { ACCESS_JUDGMENT_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import { BillingService } from './application/billing-service.ts'
import { InpatientBilling } from './application/inpatient-billing.ts'
import { InpatientFinancialAdjustments } from './application/inpatient-financial-adjustments.ts'
import { InpatientInsuranceAdjustments } from './application/inpatient-insurance-adjustments.ts'
import { InpatientInsuranceSource } from './application/inpatient-insurance-source.ts'
import { InpatientMaterialEstimate } from './application/inpatient-material-estimate.ts'
import { InpatientMaterialPlans } from './application/inpatient-material-plans.ts'
import { InpatientMaterialReservations } from './application/inpatient-material-reservations.ts'
import { InpatientPayments } from './application/inpatient-payments.ts'
import { InsuranceService } from './application/insurance-service.ts'
import {
  createInternalChargeCaptureProvider,
  createInternalPaymentGatePolicyProvider,
} from './application/narrow-ports.ts'
import { readOutpatientInsuranceSourceFromPorts } from './application/outpatient-insurance.ts'
import { OutpatientInvestigationBilling } from './application/outpatient-investigation-billing.ts'
import { OutpatientPaymentsService } from './application/outpatient-payments.ts'
import { OutpatientRefunds } from './application/outpatient-refunds.ts'
import { PaymentCollection } from './application/payment-collection.ts'
import { PaymentLedger } from './application/payment-ledger.ts'
import { RefundLedger } from './application/refund-ledger.ts'
import { createBillingRouter } from './http/routes.ts'
import { createBillingAccessContributor } from './infra/billing-access-contributor.ts'
import { BillingRepository } from './infra/billing-repository.ts'
import { InpatientBillingRepository } from './infra/inpatient-billing-repository.ts'
import {
  BILLING_DIAGNOSTICS_PEER_PORT,
  BILLING_INPATIENT_CONTEXT_PORT,
  BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK,
  BILLING_OUTPATIENT_PEER_PORT,
  BILLING_PHARMACY_PEER_PORT,
  BILLING_PORT,
  BILLING_SCOPE_LOOKUP_PORT,
  BILLING_SIMULATOR_PORT,
  BillingError,
  type BillingContextPort,
  type BillingDiagnosticsPeerPort,
  type BillingInpatientContextPort,
  type BillingModelTaskPort,
  type BillingOutpatientContextPort,
  type BillingOutpatientPeerPort,
  type BillingPharmacyPeerPort,
  type BillingPort,
  type BillingSimulatorPort,
  type DrgMaterialEstimateReadPort,
} from './ports.ts'

export interface CreateBillingInjectedModuleOptions {
  readonly billing: BillingPort
  readonly closeOnShutdown?: boolean
}

export interface CreateBillingSelfAssembleModuleOptions {
  readonly tokenSecret: string
  readonly now?: () => Date
  readonly closeOnShutdown?: boolean
}

export type CreateBillingModuleOptions =
  | CreateBillingInjectedModuleOptions
  | CreateBillingSelfAssembleModuleOptions

function isInjectedBillingOptions(
  options: CreateBillingModuleOptions,
): options is CreateBillingInjectedModuleOptions {
  return 'billing' in options && options.billing !== undefined
}

const BILLING_OWNED_TABLES = getTablesByOwner('billing').filter(
  (tableName) => getTableOwnership(tableName)?.subModule === undefined,
)

export const BILLING_OUTBOX_MISSING_CONSUMER_POLICIES: readonly OutboxMissingConsumerPolicy[] = [
  {
    kind: 'lis.process-order',
    ownerModuleId: 'billing',
    consumerModuleId: 'diagnostics',
    strategy: 'route-to-external-port',
    externalPortKey: 'service-request-feed',
    reason: 'Diagnostics module is disabled; route to external service-request-feed or acknowledge without retry backlog',
  },
  {
    kind: 'pharmacy.ready',
    ownerModuleId: 'billing',
    consumerModuleId: 'pharmacy',
    strategy: 'route-to-external-port',
    externalPortKey: 'medication-list',
    reason: 'Pharmacy module is disabled; route to external medication-list or acknowledge without retry backlog',
  },
  ...(['laboratory', 'examination', 'imaging', 'pathology'] as const).map(kind => ({
    kind: `${kind}.accept-request`,
    ownerModuleId: 'billing',
    consumerModuleId: 'diagnostics',
    strategy: 'route-to-external-port' as const,
    externalPortKey: 'service-request-feed',
    reason: `Diagnostics module is disabled for ${kind}; route to external service-request-feed or acknowledge without retry backlog`,
  })),
]

const BILLING_MODULE_METADATA = {
  id: 'billing',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  optionalConsumes: ['diagnostics', 'pharmacy', 'outpatient', 'inpatient', 'drg-cn'],
  ownedTables: BILLING_OWNED_TABLES,
  publishesHooks: [BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK],
  providesPorts: [BILLING_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createDisabledInpatientContextProxy(): BillingInpatientContextPort {
  return createDisabledPortProxy<BillingInpatientContextPort>('billing.inpatientContext', 'inpatient')
}

export function createBillingModule(options: CreateBillingModuleOptions): ModuleDefinition {
  return {
    ...BILLING_MODULE_METADATA,
    register(context) {
      context.outbox.declareMissingConsumerPolicies(BILLING_OUTBOX_MISSING_CONSUMER_POLICIES)

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      let billing: BillingPort
      let billingRepository: BillingRepository | undefined
      let outpatientPeerRef: BillingOutpatientPeerPort | undefined
      let diagnosticsPeerRef: BillingDiagnosticsPeerPort | undefined
      let pharmacyPeerRef: BillingPharmacyPeerPort | undefined
      let inpatientContextRef: BillingInpatientContextPort | undefined
      let simulatorRef: BillingSimulatorPort | undefined
      let accessJudgmentRef = context.ports.tryResolve(ACCESS_JUDGMENT_PORT)
      let hasPendingModelTaskStepFn: (workspaceId: string, taskId: string) => boolean = () => false

      if (isInjectedBillingOptions(options)) {
        billing = options.billing
        if (context.unitOfWork !== undefined) {
          billingRepository = new BillingRepository(context.unitOfWork.database)
        }
      } else {
        if (context.unitOfWork === undefined) {
          throw new Error('billing self-assembly requires ModuleHost kernel.unitOfWork')
        }
        const { database, fhir: rootFhir, commands, workspaces, businessClock } = context.unitOfWork
        const fhir = rootFhir.forModule('billing')
        const now = options.now ?? (() => new Date())
        billingRepository = new BillingRepository(database)
        const inpatientRepository = new InpatientBillingRepository(database)
        const disabledInpatientContext = createDisabledInpatientContextProxy()

        const billingContext: BillingContextPort = {
          virtualTime(actor) {
            return businessClock.now({ workspaceId: actor.workspaceId, epoch: actor.epoch })
          },
          readScenarioRunStatus(actor) {
            return workspaces.readScenarioRunStatus(actor)
          },
          assertSubjectAccess(actor, subject, mode) {
            if (accessJudgmentRef === undefined) {
              throw new BillingError('ROLE_NOT_ALLOWED', '访问判定服务未就绪，拒绝访问收费主体', 403)
            }
            if (mode === 'write') {
              accessJudgmentRef.assertSubjectWrite(actor, subject)
            } else {
              accessJudgmentRef.assertSubjectRead(actor, subject)
            }
          },
          readPaymentOwnerIdentity(scope, ownerId) {
            return diagnosticsPeerRef?.readPaymentOwnerIdentity(scope, ownerId)
          },
        }

        const billingOutpatientContext: BillingOutpatientContextPort = {
          readCaseBinding(scope, caseId) {
            return outpatientPeerRef?.readCaseBinding(scope, caseId)
          },
          readCaseBindingsByIds(scope, caseIds) {
            return outpatientPeerRef?.readCaseBindingsByIds(scope, caseIds) ?? new Map()
          },
          listArchivedCaseIds: actor => outpatientPeerRef?.listArchivedCaseIds?.(actor) ?? [],
          listCaseIdsForScenarioRun(actor) {
            return outpatientPeerRef?.listCaseIdsForScenarioRun(actor) ?? []
          },
          readInvestigationRequestState(scope, requestId) {
            return diagnosticsPeerRef?.readInvestigationRequestState(scope, requestId)
          },
          readInvestigationRequestAdmissionId(scope, requestId) {
            return diagnosticsPeerRef?.readInvestigationRequestAdmissionId(scope, requestId)
          },
          listCancelledInvestigationRequestIds(scope) {
            return diagnosticsPeerRef?.listCancelledInvestigationRequestIds(scope) ?? new Set()
          },
          listPrescriptionItems(scope, prescriptionId) {
            return pharmacyPeerRef?.listPrescriptionItems(scope, prescriptionId) ?? []
          },
          listInactivePrescriptionIds(scope) {
            return pharmacyPeerRef?.listInactivePrescriptionIds(scope) ?? new Set()
          },
          readPrescriptionPaymentState(scope, prescriptionId) {
            return pharmacyPeerRef?.readPrescriptionPaymentState(scope, prescriptionId)
          },
          listPrescriptionChargeLines(scope, prescriptionId) {
            return pharmacyPeerRef?.listPrescriptionChargeLines(scope, prescriptionId) ?? []
          },
        }

        const billingSimulator: BillingSimulatorPort = {
          readPaymentSimulatorRule(scope, ruleCode) {
            return simulatorRef?.readPaymentSimulatorRule(scope, ruleCode)
          },
        }

        const billingModelTasks: BillingModelTaskPort = {
          hasPendingModelTaskStep(workspaceId, taskId) {
            return hasPendingModelTaskStepFn(workspaceId, taskId)
          },
        }

        const billingInpatientContext: BillingInpatientContextPort = new Proxy(
          {} as BillingInpatientContextPort,
          {
            get(_target, prop) {
              const target = inpatientContextRef ?? disabledInpatientContext
              const value: unknown = Reflect.get(target, prop, target)
              return typeof value === 'function' ? value.bind(target) : value
            },
          },
        )

        let drgReadPort: DrgMaterialEstimateReadPort | undefined
        const ledger = new PaymentLedger(billingRepository)
        const collections = new PaymentCollection({
          repository: billingRepository,
          contextPort: billingContext,
          simulator: billingSimulator,
        })
        const refundLedger = new RefundLedger({
          repository: billingRepository,
          simulator: billingSimulator,
        })
        const effectivePaymentGatePolicy = resolveEffectivePaymentGatePolicy({
          capabilityScope: context.capabilityScope,
          paymentGatePolicy: context.paymentGatePolicy,
        })
        const outpatientInvestigationBilling = new OutpatientInvestigationBilling({
          repository: billingRepository,
          outpatientContext: billingOutpatientContext,
          fhir,
          ledger,
          effectivePaymentGatePolicy,
        })

        let insurance!: InsuranceService
        let inpatientInsuranceSource!: InpatientInsuranceSource
        const outpatientPayments = new OutpatientPaymentsService({
          repository: billingRepository,
          fhir,
          commands,
          contextPort: billingContext,
          outpatientContext: billingOutpatientContext,
          simulator: billingSimulator,
          ledger,
          collections,
          outpatientBilling: outpatientInvestigationBilling,
          getInsurance: () => insurance,
          now,
          tokenSecret: options.tokenSecret,
        })
        insurance = new InsuranceService({
          repository: billingRepository,
          contextPort: billingContext,
          commands,
          options: {
            now,
            readSource(actor, target) {
              if (target.kind === 'outpatient') {
                return readOutpatientInsuranceSourceFromPorts(billingRepository!, billingOutpatientContext, actor, target)
              }
              return inpatientInsuranceSource.read(actor, { kind: 'inpatient', id: target.id })
            },
            assertChangeAllowed(actor, source, action) {
              if (source.target.kind === 'inpatient') {
                inpatientInsuranceSource.assertFirstSettlementWritable(actor, source.target.id)
                return
              }
              outpatientPayments.assertOutpatientInsuranceChangeAllowed(actor, source, action)
            },
            onAllocationChanged(actor, source, transaction, effects) {
              if (source.target.kind === 'inpatient') {
                return
              }
              outpatientPayments.onOutpatientInsuranceAllocationChanged(actor, source, transaction, effects)
            },
          },
        })
        const outpatientRefunds = new OutpatientRefunds({
          repository: billingRepository,
          contextPort: billingContext,
          outpatientContext: billingOutpatientContext,
          fhir,
          commands,
          ledger: refundLedger,
          payments: ledger,
          collections,
          investigationBilling: outpatientInvestigationBilling,
          now,
          virtualTime: actor => businessClock.now({ workspaceId: actor.workspaceId, epoch: actor.epoch }),
          tokenSecret: options.tokenSecret,
          onFundsChanged: actor => outpatientPeerRef?.completeScenarioIfReady(actor) ?? [],
        })

        const inpatientBilling = new InpatientBilling({
          repository: inpatientRepository,
          inpatientContext: billingInpatientContext,
          fhir,
          commands,
        })
        const inpatientPayments = new InpatientPayments({
          repository: inpatientRepository,
          inpatientContext: billingInpatientContext,
          simulator: billingSimulator,
          commands,
          collections,
          refunds: refundLedger,
          insurance,
        })
        inpatientInsuranceSource = new InpatientInsuranceSource({
          repository: inpatientRepository,
          inpatientContext: billingInpatientContext,
          payments: inpatientPayments,
        })
        const inpatientFinancialAdjustments = new InpatientFinancialAdjustments({
          repository: inpatientRepository,
          contextPort: billingContext,
          inpatientContext: billingInpatientContext,
          simulator: billingSimulator,
          commands,
          ledger: refundLedger,
          payments: inpatientPayments,
        })
        const inpatientInsuranceAdjustments = new InpatientInsuranceAdjustments({
          repository: inpatientRepository,
          inpatientContext: billingInpatientContext,
          commands,
          insurance,
          payments: inpatientPayments,
          financialAdjustments: inpatientFinancialAdjustments,
        })
        inpatientPayments.attachFinancialAdjustmentsReader((actor, admissionId) => (
          inpatientFinancialAdjustments.snapshot(actor, admissionId)
        ))
        inpatientFinancialAdjustments.attachInsuranceProjectionReader((actor, admissionId) => (
          inpatientInsuranceAdjustments.projection(actor, admissionId)
        ))
        const materialReservations = new InpatientMaterialReservations({
          repository: inpatientRepository,
          inpatientContext: billingInpatientContext,
          commands,
          fhir,
        })
        const materialPlans = new InpatientMaterialPlans({
          repository: inpatientRepository,
          inpatientContext: billingInpatientContext,
          getDrgReadPort: () => drgReadPort,
        })
        const estimateContextStatus = (actor: ActorContext, operations: readonly string[]) => (
          identity.modelTaskContextStatus(actor, operations)
        )
        const materialEstimates = new InpatientMaterialEstimate({
          repository: inpatientRepository,
          inpatientContext: billingInpatientContext,
          modelTasks: billingModelTasks,
          commands,
          reservations: materialReservations,
          materialPlans,
          getDrgReadPort: () => drgReadPort,
          contextStatus: estimateContextStatus,
        })

        billing = new BillingService({
          insurance,
          outpatientRefunds,
          outpatientPayments,
          billingRepository,
          outpatientInvestigationBilling,
          inpatientBilling,
          inpatientRepository,
          inpatientContext: billingInpatientContext,
          inpatientPayments,
          inpatientFinancialAdjustments,
          inpatientInsuranceAdjustments,
          materialEstimates,
          materialPlans,
          materialReservations,
          onAttachDrgReadPort: (port) => {
            drgReadPort = port
          },
        })
      }

      context.ports.register(BILLING_PORT, billing, { providerModuleId: 'billing' })
      if (billingRepository !== undefined) {
        const repo = billingRepository
        context.ports.register(
          BILLING_SCOPE_LOOKUP_PORT,
          {
            findChargeRecordCaseId: (scope, chargeItemId) => repo.findChargeRecordCaseId(scope, chargeItemId),
            findCollectionTransactionScope: (scope, paymentId) => repo.findCollectionTransactionScope(scope, paymentId),
            findPaymentPreviewCaseId: (scope, previewId) => repo.findPaymentPreviewCaseId(scope, previewId),
            findMultiChargePaymentPreviewScope: (scope, previewId) => repo.findMultiChargePaymentPreviewScope(scope, previewId),
            findInsuranceEventScope: (scope, eventId) => repo.findInsuranceEventScope(scope, eventId),
            findOutpatientRefundPreviewScope: (scope, previewId) => repo.findOutpatientRefundPreviewScope(scope, previewId),
            findRefundTransactionScope: (scope, refundId) => repo.findRefundTransactionScope(scope, refundId),
          },
          { providerModuleId: 'billing' },
        )
      }

      context.mountRoutes('/', createBillingRouter({
        identity,
        billing,
      }))

      let unregisterAccessContributor: (() => void) | undefined

      return {
        link(linkContext) {
          unregisterAccessContributor?.()
          const db = context.unitOfWork?.database
          accessJudgmentRef = linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT)
          unregisterAccessContributor = db === undefined
            ? undefined
            : accessJudgmentRef?.registerTaskContributor(createBillingAccessContributor(db))
          outpatientPeerRef = linkContext.ports.tryResolve(BILLING_OUTPATIENT_PEER_PORT)
          diagnosticsPeerRef = linkContext.ports.tryResolve(BILLING_DIAGNOSTICS_PEER_PORT)
          pharmacyPeerRef = linkContext.ports.tryResolve(BILLING_PHARMACY_PEER_PORT)
          inpatientContextRef = linkContext.ports.tryResolve(BILLING_INPATIENT_CONTEXT_PORT)
          simulatorRef = linkContext.ports.tryResolve(BILLING_SIMULATOR_PORT)
          const modelExec = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
          hasPendingModelTaskStepFn = modelExec === undefined
            ? () => false
            : (workspaceId, taskId) => modelExec.hasPendingModelTaskStep(workspaceId, taskId)

          const clockNow = !isInjectedBillingOptions(options) ? options.now : undefined

          if (
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'payment-gate-policy',
            })
          ) {
            const effectivePolicy = resolveEffectivePaymentGatePolicy({
              capabilityScope: linkContext.capabilityScope,
              paymentGatePolicy: linkContext.paymentGatePolicy,
            })
            linkContext.ports.register(
              PAYMENT_GATE_POLICY_PORT,
              createInternalPaymentGatePolicyProvider({
                isReturnRegistration: (...args) => outpatientPeerRef?.isReturnRegistration(...args) ?? false,
                defaultPolicy: effectivePolicy,
                billingRepository,
                readInvestigationRequestState: (scope, requestId) => (
                  diagnosticsPeerRef?.readInvestigationRequestState(scope, requestId)
                ),
                now: clockNow,
              }),
              { providerModuleId: 'billing' },
            )
          }

          if (
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'charge-capture',
            })
          ) {
            linkContext.ports.register(
              CHARGE_CAPTURE_PORT,
              createInternalChargeCaptureProvider({
                enabled: false,
                now: clockNow,
              }),
              { providerModuleId: 'billing' },
            )
          }
        },
        healthCheck: () => ({
          ok: true,
          message: 'Billing module ready',
          details: {
            ownedTableCount: BILLING_OWNED_TABLES.length,
          },
        }),
        shutdown: () => {
          unregisterAccessContributor?.()
          unregisterAccessContributor = undefined
          accessJudgmentRef = undefined
          outpatientPeerRef = undefined
          diagnosticsPeerRef = undefined
          pharmacyPeerRef = undefined
          inpatientContextRef = undefined
          simulatorRef = undefined
          hasPendingModelTaskStepFn = () => false
          if (options.closeOnShutdown !== false) {
            billing.close()
          }
        },
      }
    },
  }
}

export const billingModule: ModuleDefinition = {
  ...BILLING_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(BILLING_PORT)) {
      throw new Error('billingModule requires createBillingModule(...) to supply a BillingPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const billing = context.ports.resolve(BILLING_PORT)
    context.mountRoutes('/', createBillingRouter({ identity, billing }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Billing module ready',
        details: {
          ownedTableCount: BILLING_OWNED_TABLES.length,
        },
      }),
      shutdown: () => {
        billing.close()
      },
    }
  },
}
