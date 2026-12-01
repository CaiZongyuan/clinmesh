import { getDefaultCompiledHospitalPack } from '../../modules/hospital-catalog/index.ts'

/** 独立的合成参数摘录；FM39 是联合验收目标，并非准备资料时产生的分组结果。 */
export const syntheticPciDrgPaymentParameters = getDefaultCompiledHospitalPack().policies.pciDrgPaymentParameters
