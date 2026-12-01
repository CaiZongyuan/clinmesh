import { getDefaultCompiledHospitalPack } from '../../modules/hospital-catalog/index.ts'

/**
 * 固定版本合成医院 DRG 支付参数：独立身份，仅覆盖明确列出的演示病组；
 * 未列出的病组按参数缺口如实报告，不用通用分组结果乘以任何地区真实点值。
 */
export const syntheticDrgPaymentParameters = getDefaultCompiledHospitalPack().policies.drgPaymentParameters
