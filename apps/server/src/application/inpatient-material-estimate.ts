import {
  InpatientBillingRepository,
  InpatientMaterialEstimate as ModuleInpatientMaterialEstimate,
} from '../modules/billing/index.ts'
import {
  createBillingInpatientContextAdapter,
  createBillingModelTaskAdapter,
} from './billing-context-adapter.ts'
import type { ActorContext } from './command-executor.ts'
import type { InpatientService } from './inpatient-service.ts'

export class InpatientMaterialEstimate extends ModuleInpatientMaterialEstimate {
  constructor(
    owner: InpatientService,
    contextStatus: (context: ActorContext, operations: readonly string[]) => 'active' | 'inactive' | 'superseded',
  ) {
    super({
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
      modelTasks: createBillingModelTaskAdapter(owner.database),
      commands: owner.commands,
      reservations: owner.materialReservations,
      materialPlans: owner.materialPlans,
      getDrgReadPort: () => owner.drgReadPort,
      contextStatus,
    })
  }
}
