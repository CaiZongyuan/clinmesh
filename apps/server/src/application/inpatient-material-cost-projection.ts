import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import {
  InpatientBillingRepository,
  pendingMaterialDraftCostDeltaFromDeps,
  readPendingMaterialDraftsFromDeps,
} from '../modules/billing/index.ts'
import { createBillingInpatientContextAdapter } from './billing-context-adapter.ts'
import type { ActorContext } from './command-executor.ts'
import type { InpatientService } from './inpatient-service.ts'

export function readPendingMaterialDrafts(
  owner: InpatientService,
  context: ActorContext,
  admissionId: string,
  overridden?: string | { requestId: string; surgeryStage: SurgeryExecutionStage },
) {
  return readPendingMaterialDraftsFromDeps(
    {
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
    },
    context,
    admissionId,
    overridden,
  )
}

export function pendingMaterialDraftCostDelta(
  owner: InpatientService,
  context: ActorContext,
  admissionId: string,
  overridden?: string | { requestId: string; surgeryStage: SurgeryExecutionStage },
) {
  return pendingMaterialDraftCostDeltaFromDeps(
    {
      repository: new InpatientBillingRepository(owner.database),
      inpatientContext: createBillingInpatientContextAdapter(owner),
      reservations: owner.materialReservations,
    },
    context,
    admissionId,
    overridden,
  )
}
