import {
  getDefaultCompiledHospitalPack,
  readMaterialSnapshot,
  storeMaterialSnapshot,
} from '../../modules/hospital-catalog/index.ts'

export { readMaterialSnapshot, storeMaterialSnapshot }

export const cardiovascularMaterials = getDefaultCompiledHospitalPack().cardiovascularMaterials
