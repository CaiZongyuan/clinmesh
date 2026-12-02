import type { MedicationPackageInsert, MedicationRoute, MedicationSafetyRule } from '@clinmesh/contracts/medication-safety'
import type {
  ReferenceMedicalService,
  ReferenceMedicationProduct,
  ReferenceValueSetEntry,
} from '@clinmesh/contracts/reference-data'
import type { ScenarioProductMedicationCatalogItem } from '@clinmesh/contracts/scenario'
import {
  buildHospitalBaselineFromPack,
  enableStandardMedicationRulesWithPack,
  getStandardMedicationDoseBasis,
  getStandardMedicationPackageInsert,
  getStandardMedicationRoutes,
  getStandardMedicationSafety,
  type HospitalBaseline,
} from '../domain/hospital-pack-compiler.ts'
import {
  investigationLoincCoding,
  resolveUcumUnit,
} from '../domain/reference-coding-package.ts'
import { getDefaultCompiledHospitalPack } from './hospital-pack-loader.ts'

export function createHospitalBaseline(
  medicationProducts: readonly ReferenceMedicationProduct[],
  medicalServices: readonly ReferenceMedicalService[],
  valueSetEntries: readonly ReferenceValueSetEntry[],
): HospitalBaseline {
  return buildHospitalBaselineFromPack(
    getDefaultCompiledHospitalPack(),
    medicationProducts,
    medicalServices,
    valueSetEntries,
    { investigationLoincCoding, resolveUcumUnit },
  )
}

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

export function standardMedicationPackageInsert(id: string): MedicationPackageInsert | undefined {
  return getStandardMedicationPackageInsert(getDefaultCompiledHospitalPack(), id)
}

export const cardiovascularMaterials = getDefaultCompiledHospitalPack().cardiovascularMaterials
export const syntheticInpatientSurgeryCatalog = getDefaultCompiledHospitalPack().inpatientSurgeryCatalog
export const syntheticDrgPaymentParameters = getDefaultCompiledHospitalPack().policies.drgPaymentParameters
export const syntheticPciDrgPaymentParameters = getDefaultCompiledHospitalPack().policies.pciDrgPaymentParameters
export const syntheticAngiographyDrgPaymentParameters = getDefaultCompiledHospitalPack().policies.angiographyDrgPaymentParameters
