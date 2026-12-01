import { getDefaultCompiledHospitalPack } from '../../modules/hospital-catalog/index.ts'

/** 只适用于合成冠脉造影阶段，独立身份不覆盖既有 PCI 或其他病组参数。 */
export const syntheticAngiographyDrgPaymentParameters = getDefaultCompiledHospitalPack().policies.angiographyDrgPaymentParameters
