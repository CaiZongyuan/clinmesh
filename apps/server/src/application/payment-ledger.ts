import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  BillingRepository,
  PaymentLedger as ModulePaymentLedger,
} from '../modules/billing/index.ts'

export class PaymentLedger extends ModulePaymentLedger {
  constructor(database: ClinMeshDatabase) {
    super(new BillingRepository(database))
  }
}
