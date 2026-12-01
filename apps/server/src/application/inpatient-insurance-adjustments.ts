import {
  InpatientBillingRepository,
  InpatientInsuranceAdjustments as ModuleInpatientInsuranceAdjustments,
} from '../modules/billing/index.ts'
import { createBillingInpatientContextAdapter } from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'

export class InpatientInsuranceAdjustments extends ModuleInpatientInsuranceAdjustments {
  constructor(owner: InpatientService) {
    super({
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
      commands: owner.commands,
      insurance: owner.workflow.insurance,
      payments: owner.payments,
      financialAdjustments: owner.financialAdjustments,
    })
  }
}
