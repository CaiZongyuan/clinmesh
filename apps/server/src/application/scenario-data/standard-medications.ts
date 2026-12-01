import type { MedicationRoute, MedicationSafetyRule } from '@clinmesh/contracts/medication-safety'
import type { ScenarioProductMedicationCatalogItem } from '@clinmesh/contracts/scenario'
import {
  enableStandardMedicationRulesWithPack,
  getDefaultCompiledHospitalPack,
  getStandardMedicationDoseBasis,
  getStandardMedicationRoutes,
  getStandardMedicationSafety,
} from '../../modules/hospital-catalog/index.ts'

export function standardMedicationSafety(id: string): MedicationSafetyRule | undefined {
  return getStandardMedicationSafety(getDefaultCompiledHospitalPack(), id)
}

export function standardMedicationDoseBasis(id: string) {
  return getStandardMedicationDoseBasis(getDefaultCompiledHospitalPack(), id)
}

export function standardMedicationRoutes(
  id: string,
): { defaultRouteCode: MedicationRoute; allowedRouteCodes: MedicationRoute[] } | undefined {
  return getStandardMedicationRoutes(getDefaultCompiledHospitalPack(), id)
}

export function standardMedicationCatalog(): ScenarioProductMedicationCatalogItem[] {
  return getDefaultCompiledHospitalPack().standardMedications.map(item => structuredClone(item))
}

export function enableStandardMedicationRules(
  medications: ScenarioProductMedicationCatalogItem[],
): ScenarioProductMedicationCatalogItem[] {
  return enableStandardMedicationRulesWithPack(getDefaultCompiledHospitalPack(), medications)
}
