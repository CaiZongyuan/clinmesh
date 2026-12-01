import type { paymentSimulatorRuleSchema } from '@clinmesh/contracts/his'
import type { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import { resolvePaymentChannel } from '../modules/billing/index.ts'
import { createBillingSimulatorAdapter } from './billing-context-adapter.ts'

export function paymentChannelPlan(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  rule: z.infer<typeof paymentSimulatorRuleSchema>,
) {
  return resolvePaymentChannel(createBillingSimulatorAdapter(database), context, rule)
}
