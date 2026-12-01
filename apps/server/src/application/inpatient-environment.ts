import type { MedicationPackageInsert } from '@clinmesh/contracts/medication-safety'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository, RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import { HospitalCatalogRepository } from '../modules/hospital-catalog/index.ts'
import {
  backfillMedicationPackageInsertsFromCatalog,
  seedInpatientEnvironmentFromPorts,
  type SeedInpatientEnvironmentOptions,
} from '../modules/inpatient/index.ts'
import type { createHospitalBaseline } from './scenario-data/hospital-baseline.ts'
import { syntheticInpatientSurgeryCatalog } from './scenario-data/inpatient-surgery-catalog.ts'
import { standardMedicationPackageInsert } from './scenario-data/medication-package-inserts.ts'
import {
  standardMedicationDoseBasis,
  standardMedicationRoutes,
  standardMedicationSafety,
} from './scenario-data/standard-medications.ts'

export function backfillMedicationPackageInserts(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  resolveInsert: (id: string) => MedicationPackageInsert | undefined = standardMedicationPackageInsert,
): void {
  backfillMedicationPackageInsertsFromCatalog(new HospitalCatalogRepository(database), context, resolveInsert)
}

export function seedInpatientEnvironment(
  database: ClinMeshDatabase,
  fhir: FhirRepository,
  context: RepositoryContext,
  medications: ReturnType<typeof createHospitalBaseline>['catalog']['medications'],
  options?: SeedInpatientEnvironmentOptions,
): void {
  seedInpatientEnvironmentFromPorts(
    new HospitalCatalogRepository(database),
    fhir,
    context,
    medications,
    {
      resolveMedicationDoseBasis: standardMedicationDoseBasis,
      resolveMedicationRoutes: standardMedicationRoutes,
      resolveMedicationSafety: standardMedicationSafety,
      resolvePackageInsert: standardMedicationPackageInsert,
      surgeryCatalog: syntheticInpatientSurgeryCatalog,
      ...options,
    },
  )
}
