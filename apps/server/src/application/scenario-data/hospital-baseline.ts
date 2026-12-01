import type {
  ReferenceMedicalService,
  ReferenceMedicationProduct,
  ReferenceValueSetEntry,
} from '@clinmesh/contracts/reference-data'
import {
  buildHospitalBaselineFromPack,
  getDefaultCompiledHospitalPack,
  type HospitalBaseline,
} from '../../modules/hospital-catalog/index.ts'
import {
  investigationLoincCoding,
  resolveUcumUnit,
} from './reference-coding-package.ts'

export type { HospitalBaseline }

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
