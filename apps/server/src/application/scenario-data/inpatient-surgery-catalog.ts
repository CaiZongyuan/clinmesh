import { getDefaultCompiledHospitalPack } from '../../modules/hospital-catalog/index.ts'

/** 固定八条来源摘录；院内收费ID与合成演示价独立于临床分类编码。 */
export const syntheticInpatientSurgeryCatalog = getDefaultCompiledHospitalPack().inpatientSurgeryCatalog
