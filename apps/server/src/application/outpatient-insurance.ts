import type { InsuranceSource, InsuranceTarget } from '@clinmesh/contracts/insurance'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  BillingRepository,
  readOutpatientInsuranceAllocationsFromRepository,
  readOutpatientInsuranceSourceFromPorts,
} from '../modules/billing/index.ts'
import { createBillingOutpatientContextAdapter } from './billing-context-adapter.ts'
import type { ActorContext } from './command-executor.ts'

export function readOutpatientInsuranceAllocations(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
): Set<string> {
  return readOutpatientInsuranceAllocationsFromRepository(new BillingRepository(database), context, caseId)
}

export function readOutpatientInsuranceSource(
  database: ClinMeshDatabase,
  context: ActorContext,
  target: InsuranceTarget,
): InsuranceSource {
  return readOutpatientInsuranceSourceFromPorts(
    new BillingRepository(database),
    createBillingOutpatientContextAdapter(database),
    context,
    target,
  )
}
