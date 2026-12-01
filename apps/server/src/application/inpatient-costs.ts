import type { InpatientDrgSimulation } from '@clinmesh/contracts/inpatient-drg-simulation'
import {
  assertInpatientCostExplanation,
  type BillingPlannedMaterialInput,
} from '../modules/billing/index.ts'
import type { ActorContext } from './command-executor.ts'
import type { InpatientService } from './inpatient-service.ts'

export { assertInpatientCostExplanation }

export function readInpatientCosts(
  owner: InpatientService,
  context: ActorContext,
  admissionId: string,
  planned?: BillingPlannedMaterialInput,
  evaluated?: InpatientDrgSimulation | null,
) {
  return owner.billingService.readInpatientCosts(context, admissionId, planned, evaluated)
}

export function readInpatientSurgeryUsage(
  owner: InpatientService,
  context: ActorContext,
  admissionId: string,
) {
  return owner.billingService.readInpatientSurgeryUsage(context, admissionId)
}
