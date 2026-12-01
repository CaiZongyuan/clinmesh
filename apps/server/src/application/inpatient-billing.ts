import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import {
  InpatientBilling as ModuleInpatientBilling,
  InpatientBillingRepository,
  type InpatientEffects,
} from '../modules/billing/index.ts'
import { createStandaloneBillingInpatientContextAdapter } from './billing-context-adapter.ts'

export type { InpatientEffects }

export class InpatientBilling extends ModuleInpatientBilling {
  constructor(database: ClinMeshDatabase, fhir: FhirRepository) {
    super({
      repository: new InpatientBillingRepository(database),
      inpatientContext: createStandaloneBillingInpatientContextAdapter(database, fhir),
      fhir,
    })
  }
}
