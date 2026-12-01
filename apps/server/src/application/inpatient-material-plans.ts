import {
  InpatientBillingRepository,
  InpatientMaterialPlans as ModuleInpatientMaterialPlans,
} from '../modules/billing/index.ts'
import { createBillingInpatientContextAdapter } from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'

export class InpatientMaterialPlans extends ModuleInpatientMaterialPlans {
  constructor(owner: InpatientService) {
    super({
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
      getDrgReadPort: () => owner.drgReadPort,
    })
  }
}
