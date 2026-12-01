import {
  BillingRepository,
  InpatientBillingRepository,
  InpatientFinancialAdjustments as ModuleInpatientFinancialAdjustments,
  RefundLedger,
  type InpatientInsuranceProjection,
} from '../modules/billing/index.ts'
import {
  createBillingContextAdapter,
  createBillingInpatientContextAdapter,
  createBillingSimulatorAdapter,
} from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'

export type { InpatientInsuranceProjection }

export class InpatientFinancialAdjustments extends ModuleInpatientFinancialAdjustments {
  constructor(owner: InpatientService) {
    const billingRepository = new BillingRepository(owner.database)
    const contextPort = createBillingContextAdapter(owner.database)
    const simulator = createBillingSimulatorAdapter(owner.database)
    super({
      repository: new InpatientBillingRepository(owner.database),
      contextPort,
      inpatientContext: createBillingInpatientContextAdapter(owner),
      simulator,
      commands: owner.commands,
      ledger: new RefundLedger({ repository: billingRepository, simulator }),
      payments: owner.payments,
      readInsuranceProjection: (context, admissionId) => owner.insuranceAdjustments.projection(context, admissionId),
    })
  }
}
