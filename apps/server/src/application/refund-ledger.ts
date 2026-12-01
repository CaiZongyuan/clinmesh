import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  BillingRepository,
  RefundLedger as ModuleRefundLedger,
  type RefundSource,
} from '../modules/billing/index.ts'
import { createBillingSimulatorAdapter } from './billing-context-adapter.ts'

export type { RefundSource }

export class RefundLedger extends ModuleRefundLedger {
  constructor(database: ClinMeshDatabase) {
    super({
      repository: new BillingRepository(database),
      simulator: createBillingSimulatorAdapter(database),
    })
  }
}
