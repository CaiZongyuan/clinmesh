import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import {
  InpatientBillingRepository,
  materialEstimateBasisSchema,
  readMaterialEstimateBasisFromDeps,
  supportsMaterialEstimate,
} from '../modules/billing/index.ts'
import { createBillingInpatientContextAdapter } from './billing-context-adapter.ts'
import type { ActorContext } from './command-executor.ts'
import type { InpatientService } from './inpatient-service.ts'

export { materialEstimateBasisSchema, supportsMaterialEstimate }

export function readMaterialEstimateBasis(
  owner: InpatientService,
  context: ActorContext,
  admissionId: string,
  requestId: string,
  stage: SurgeryExecutionStage = 'primary',
) {
  return readMaterialEstimateBasisFromDeps(
    {
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
      reservations: owner.materialReservations,
      materialPlans: owner.materialPlans,
      getDrgReadPort: () => owner.drgReadPort,
    },
    context,
    admissionId,
    requestId,
    stage,
  )
}
