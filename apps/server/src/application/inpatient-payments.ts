import {
  BillingRepository,
  firstSettlementBasis,
  InpatientBillingRepository,
  InpatientPayments as ModuleInpatientPayments,
  PaymentCollection,
  RefundLedger,
} from '../modules/billing/index.ts'
import {
  createBillingContextAdapter,
  createBillingInpatientContextAdapter,
  createBillingSimulatorAdapter,
} from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'

export { firstSettlementBasis }

export class InpatientPayments extends ModuleInpatientPayments {
  constructor(owner: InpatientService) {
    const billingRepository = new BillingRepository(owner.database)
    const contextPort = createBillingContextAdapter(owner.database)
    const simulator = createBillingSimulatorAdapter(owner.database)
    super({
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
      simulator,
      commands: owner.commands,
      collections: new PaymentCollection({ repository: billingRepository, contextPort, simulator }),
      refunds: new RefundLedger({ repository: billingRepository, simulator }),
      insurance: owner.workflow.insurance,
      readFinancialAdjustmentsSnapshot: (context, admissionId) => owner.financialAdjustments.snapshot(context, admissionId),
    })
  }
}
