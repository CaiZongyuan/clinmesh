import { inpatientDiagnosisSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { InpatientCosts, InpatientSurgeryUsage } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { inpatientMaterialEstimateCandidateSchema } from '@clinmesh/contracts/inpatient-material-estimate'
import { pciSelectionProcedureCodes } from '@clinmesh/contracts/inpatient-pci-selection'
import { inpatientSurgeryRequestSchema } from '@clinmesh/contracts/inpatient-surgery'
import { z } from 'zod'

export const COVERAGE_NOTE = '收费进度仅表达已发生收费净额占推演总额的比例，与成本覆盖不同；'
  + '合成医院支付参考与患者医保独立，缺少成本时不作完整盈亏结论，费用提示不自动调整治疗。'

/** 显式合成等效组；同组每次只选一件，不从产品名称或价格推断等效。 */
export const PCI_EQUIVALENT_GROUPS = [{
  id: 'synthetic-pci-stent-3.0x18',
  category: 'stent',
  specification: '药物洗脱支架，3.0×18 mm，合成院内规格',
  unit: '枚',
  members: [
    { materialId: 'hospital-material-pci-stent', version: 1 },
    { materialId: 'hospital-material-pci-stent-equivalent-b', version: 1 },
  ],
}] as const

export const materialEstimateBasisSchema = z.object({
  request: inpatientSurgeryRequestSchema.omit({ preopCheck: true, consentConfirmation: true, preopOrderPolicy: true }),
  diagnosis: inpatientDiagnosisSchema,
  investigations: inpatientInvestigationsSchema,
  candidates: z.array(inpatientMaterialEstimateCandidateSchema),
  evidencePackage: z.object({ id: z.string(), version: z.string() }).strict(),
}).strict()

export type MaterialEstimateBasis = z.infer<typeof materialEstimateBasisSchema>

export const supportsMaterialEstimate = (code: string): boolean => (
  ['88.5500', '88.5600', ...pciSelectionProcedureCodes].includes(code)
)

export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalizeJsonValue(entry)]),
  )
}

export function validateInpatientCostExplanation(
  explanation: string | null,
  costs?: InpatientCosts | null,
  usage: ReadonlyArray<Pick<InpatientSurgeryUsage, 'usedFen' | 'additionalFen'>> = [],
  equivalentAmounts: readonly number[] = [],
): { ok: true } | { ok: false; message: string } {
  if (explanation === null) return { ok: true }
  if (!costs) {
    return { ok: false, message: '费用说明缺少确定性金额依据' }
  }
  const components = costs.projectionComplete
    ? Object.values(costs.components)
    : [costs.components.formalChargesFen, costs.components.pendingOrdersFen, costs.components.plannedSurgeryFen]
  const amounts = [
    ...equivalentAmounts,
    ...components,
    costs.currentPaymentReference?.referenceFen,
    costs.projectedPaymentReference?.referenceFen,
    costs.currentDifferenceFen,
    costs.projectedDifferenceFen,
    ...usage.flatMap(item => [item.usedFen, item.additionalFen]),
    usage.reduce((sum, item) => sum + item.usedFen, 0),
    usage.reduce((sum, item) => sum + item.additionalFen, 0),
  ].filter((amount): amount is number => amount != null)
  const compact = (value: string) => (value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value)
  const fen = new Set(amounts.map(String))
  const yuan = new Set(amounts.map(amount => {
    const absolute = BigInt(Math.abs(amount))
    return compact(`${amount < 0 ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`)
  }))
  const normalized = explanation.normalize('NFKC').replaceAll('−', '-')
    .replace(/\b(?:CNY|RMB)\s*(?=[+-]?\d)/gi, '¥')
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '')
  const mentioned = [
    ...normalized.matchAll(/(?<![A-Za-z0-9])-?\d+(?:\.\d+)?(?![A-Za-z0-9])/g),
    ...normalized.matchAll(/(?<!\d)-?\d+(?:\.\d+)?(?=\s*(?:万元|元|分))/g),
  ]
  const supported = mentioned.every(match => {
    const value = compact(match[0])
    const after = normalized.slice(match.index + match[0].length).trimStart()
    if (after.startsWith('万')) return false
    if (after.startsWith('分')) return fen.has(value)
    if (after.startsWith('元') || /[￥¥]$|人民币$/.test(normalized.slice(0, match.index).trimEnd())) {
      return yuan.has(value)
    }
    return false
  })
  if (
    !supported
    || /[零〇一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟萬億]+[元分圆块]/.test(normalized)
    || /\d[eE][+-]?\d/.test(normalized)
  ) {
    return { ok: false, message: '费用说明含有确定性费用块之外的金额或单位' }
  }
  return { ok: true }
}
