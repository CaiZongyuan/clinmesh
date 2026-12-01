import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  BillingRepository,
  PaymentCollection as ModulePaymentCollection,
} from '../modules/billing/index.ts'
import {
  createBillingContextAdapter,
  createBillingSimulatorAdapter,
} from './billing-context-adapter.ts'

export class PaymentCollection extends ModulePaymentCollection {
  constructor(database: ClinMeshDatabase) {
    super({
      repository: new BillingRepository(database),
      contextPort: createBillingContextAdapter(database),
      simulator: createBillingSimulatorAdapter(database),
    })
  }
}
