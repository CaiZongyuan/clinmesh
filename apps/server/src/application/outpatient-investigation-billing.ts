import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  BillingRepository,
  defaultSyntheticLaboratoryPriceFen,
  laboratoryOutpatientPrice,
  OutpatientInvestigationBilling as ModuleOutpatientInvestigationBilling,
  serviceOutpatientPrice,
} from '../modules/billing/index.ts'
import { createBillingOutpatientContextAdapter } from './billing-context-adapter.ts'

export {
  defaultSyntheticLaboratoryPriceFen,
  laboratoryOutpatientPrice,
  serviceOutpatientPrice,
}

export class OutpatientInvestigationBilling extends ModuleOutpatientInvestigationBilling {
  constructor(database: ClinMeshDatabase) {
    super({
      repository: new BillingRepository(database),
      outpatientContext: createBillingOutpatientContextAdapter(database),
    })
  }
}
