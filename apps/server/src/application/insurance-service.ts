import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import {
  BillingRepository,
  InsuranceError,
  InsuranceService as ModuleInsuranceService,
  readInsuranceCoverageFromRepository,
  type InsuranceOptions,
  type InsuranceSource,
  type InsuranceTarget,
} from '../modules/billing/index.ts'
import { createBillingContextAdapter } from './billing-context-adapter.ts'
import type { CommandExecutor } from './command-executor.ts'

export { InsuranceError, type InsuranceOptions, type InsuranceSource, type InsuranceTarget }

export function readInsuranceCoverage(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  reference: string,
): number {
  return readInsuranceCoverageFromRepository(new BillingRepository(database), context, reference)
}

export class InsuranceService extends ModuleInsuranceService {
  constructor(
    database: ClinMeshDatabase,
    commands: CommandExecutor,
    options: InsuranceOptions,
  ) {
    super({
      repository: new BillingRepository(database),
      contextPort: createBillingContextAdapter(database),
      commands,
      options,
    })
  }
}
