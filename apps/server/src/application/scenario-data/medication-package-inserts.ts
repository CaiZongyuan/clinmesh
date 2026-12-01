import type { MedicationPackageInsert } from '@clinmesh/contracts/medication-safety'
import {
  getDefaultCompiledHospitalPack,
  getStandardMedicationPackageInsert,
} from '../../modules/hospital-catalog/index.ts'

export function standardMedicationPackageInsert(id: string): MedicationPackageInsert | undefined {
  return getStandardMedicationPackageInsert(getDefaultCompiledHospitalPack(), id)
}
