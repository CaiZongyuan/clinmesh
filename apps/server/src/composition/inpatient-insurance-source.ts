import {
  InpatientBillingRepository,
  InpatientInsuranceSource as ModuleInpatientInsuranceSource,
} from '../modules/billing/index.ts'
import { createBillingInpatientContextAdapter } from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'

export class InpatientInsuranceSource extends ModuleInpatientInsuranceSource {
  constructor(owner: InpatientService) {
    super({
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
      payments: owner.payments,
    })
  }
}
