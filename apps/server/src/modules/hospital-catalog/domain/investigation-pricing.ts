import type { LaboratoryServiceSnapshot, OutpatientInvestigationPrice } from '@clinmesh/contracts/his'

export type InvestigationCategory = 'laboratory' | 'imaging' | 'pathology' | 'examination'

const source = 'synthetic-outpatient-investigation-2026-10-26-v1'
const panelPrefix = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/laboratory-panel-cn#2026-09-01#'
const wstPrefix = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026#2026#'

const laboratoryPrices: Readonly<Record<string, number>> = {
  [`${panelPrefix}CN-LAB-CBC`]: 2500,
  [`${panelPrefix}CN-LAB-CBC-5DIFF`]: 2500,
  [`${wstPrefix}0100101A`]: 800,
  [`${wstPrefix}0100201A`]: 800,
  [`${wstPrefix}0100301A`]: 800,
  [`${wstPrefix}0100401A`]: 800,
  [`${wstPrefix}0100501A`]: 800,
  [`${wstPrefix}0100601A`]: 800,
  [`${wstPrefix}0100701A`]: 800,
  [`${wstPrefix}0100801A`]: 800,
  [`${panelPrefix}CN-LAB-CARDIAC`]: 18000,
  [`${wstPrefix}2100104A`]: 2500,
  [`${wstPrefix}2100304A`]: 4000,
  [`${wstPrefix}2100404A`]: 6000,
  [`${wstPrefix}2100404B`]: 8000,
  [`${wstPrefix}2100504A`]: 6000,
  [`${wstPrefix}2100604A`]: 10000,
  [`${wstPrefix}2100704A`]: 12000,
  [`${panelPrefix}CN-LAB-LIPIDS`]: 5500,
  [`${wstPrefix}2000104A`]: 800,
  [`${wstPrefix}2000204A`]: 800,
  [`${wstPrefix}2000304A`]: 1500,
  [`${wstPrefix}2000404A`]: 1500,
  [`${wstPrefix}2000604A`]: 2000,
  [`${wstPrefix}2000704A`]: 2000,
  [`${panelPrefix}CN-LAB-RENAL`]: 4000,
  [`${wstPrefix}1700204A`]: 800,
  [`${wstPrefix}1700304A`]: 800,
  [`${wstPrefix}1700404A`]: 1000,
  [`${wstPrefix}1101204A`]: 2500,
  [`${panelPrefix}CN-LAB-ELECTROLYTES`]: 3500,
  [`${wstPrefix}1400205A`]: 800,
  [`${wstPrefix}1400305A`]: 800,
  [`${wstPrefix}1400404A`]: 800,
  [`${wstPrefix}1400505A`]: 800,
  [`${wstPrefix}1400605A`]: 800,
  [`${wstPrefix}1400705A`]: 800,
  [`${panelPrefix}CN-LAB-HBA1C`]: 5000,
  [`${wstPrefix}1100301A`]: 5000,
  [`${panelPrefix}CN-LAB-COAGULATION`]: 6500,
  [`${wstPrefix}0500103A`]: 1500,
  [`${wstPrefix}0500203A`]: 1500,
  [`${wstPrefix}0500303A`]: 1500,
  [`${wstPrefix}0500403A`]: 1500,
  [`${wstPrefix}0500503A`]: 1500,
  [`${wstPrefix}0501703A`]: 4500,
  [`${wstPrefix}0100901A`]: 1500,
  [`${wstPrefix}0300101A`]: 1500,
  [`${panelPrefix}CN-LAB-LIVER`]: 5500,
  [`${panelPrefix}CN-LAB-LIVER-RENAL`]: 8500,
  [`${wstPrefix}1100104A`]: 800,
  [`${wstPrefix}1100204A`]: 800,
  [`${wstPrefix}1500104A`]: 800,
  [`${wstPrefix}1500204A`]: 800,
  [`${wstPrefix}1500404A`]: 800,
  [`${wstPrefix}1500504A`]: 2000,
  [`${wstPrefix}1500604A`]: 1200,
  [`${wstPrefix}1500704A`]: 1000,
  [`${wstPrefix}1500904A`]: 800,
  [`${wstPrefix}1501104A`]: 1500,
  [`${wstPrefix}1501204A`]: 2500,
  [`${wstPrefix}1700504A`]: 800,
  [`${wstPrefix}1700604A`]: 800,
  [`${wstPrefix}1400805A`]: 1500,
  [`${panelPrefix}CN-LAB-FASTING-GLUCOSE`]: 1000,
  [`${wstPrefix}1700104A`]: 1000,
  [`${wstPrefix}1701204A`]: 4500,
  [`${panelPrefix}CN-LAB-URINALYSIS`]: 2000,
  [`${wstPrefix}0600110D`]: 500,
  [`${wstPrefix}0600210D`]: 500,
  [`${wstPrefix}0600310D`]: 500,
  [`${wstPrefix}0600410D`]: 500,
  [`${wstPrefix}0600510D`]: 500,
  [`${wstPrefix}0600610D`]: 500,
  [`${wstPrefix}0600710B`]: 500,
  [`${wstPrefix}0600810D`]: 500,
  [`${wstPrefix}0600910D`]: 500,
  [`${wstPrefix}0601010D`]: 500,
  [`${panelPrefix}CN-LAB-INFLAMMATION`]: 9500,
  [`${wstPrefix}1101405A`]: 2500,
  [`${wstPrefix}1101504A`]: 6500,
  [`${panelPrefix}CN-LAB-HBV-5`]: 6500,
  [`${wstPrefix}2400104B`]: 1500,
  [`${wstPrefix}2400204B`]: 1500,
  [`${wstPrefix}2400304B`]: 1500,
  [`${wstPrefix}2400404B`]: 1500,
  [`${wstPrefix}2400504B`]: 1500,
  [`${panelPrefix}CN-LAB-THYROID`]: 12000,
  [`${wstPrefix}1200604A`]: 3000,
  [`${wstPrefix}1200704A`]: 2500,
  [`${wstPrefix}1200804A`]: 2500,
  [`${wstPrefix}1200904A`]: 3000,
  [`${wstPrefix}1201004A`]: 3000,
  [`${panelPrefix}CN-LAB-TUMOR-BASIC`]: 22000,
  [`${wstPrefix}1102804A`]: 4500,
  [`${wstPrefix}1600104A`]: 4000,
  [`${wstPrefix}1600204A`]: 4000,
  [`${wstPrefix}1600604A`]: 5000,
  [`${wstPrefix}1600704A`]: 5000,
  [`${wstPrefix}1600804A`]: 5000,
  [`${wstPrefix}1601504A`]: 5000,
  [`${wstPrefix}1601604A`]: 5000,
}

export function defaultSyntheticLaboratoryPriceFen(coding: {
  code: string
  system: string
  version: string
}): number | undefined {
  const key = `${coding.system}#${coding.version}#${coding.code}`
  return Object.hasOwn(laboratoryPrices, key) ? laboratoryPrices[key] : undefined
}

const servicePrices: Readonly<Record<string, { category: InvestigationCategory; priceFen: number; unit: string }>> = {
  'examination-ecg-12-lead': { category: 'examination', priceFen: 3000, unit: '次检查' },
  'examination-tte': { category: 'examination', priceFen: 18000, unit: '次检查' },
  'examination-thyroid-neck-ultrasound': { category: 'examination', priceFen: 18000, unit: '次检查' },
  'imaging-chest-radiograph': { category: 'imaging', priceFen: 8000, unit: '次检查' },
  'imaging-chest-ct-plain': { category: 'imaging', priceFen: 30000, unit: '次检查' },
  'pathology-breast-slide-consultation': { category: 'pathology', priceFen: 20000, unit: '次会诊' },
}

export function syntheticOutpatientInvestigationPrice(
  id: string,
  priceFen: number,
  unit: string,
): OutpatientInvestigationPrice {
  return {
    id: `outpatient-charge-definition-${id}`,
    version: 1,
    priceFen,
    unit,
    currency: 'CNY',
    effectiveOn: '2026-08-24',
    source,
  }
}

export function publishedLaboratoryOutpatientPrice(item: {
  id: string
  priceFen: number
  version: number
}): OutpatientInvestigationPrice | undefined {
  return item.priceFen <= 0
    ? undefined
    : {
        ...syntheticOutpatientInvestigationPrice(item.id, item.priceFen, '项目'),
        source: 'published-synthetic-laboratory-price',
        version: item.version,
      }
}

/** 编码身份经过明确配置才有合成价格；目录零值始终不是免费。 */
export function laboratoryOutpatientPrice(
  service: Pick<LaboratoryServiceSnapshot, 'id' | 'outpatientBilling' | 'priceFen' | 'version'> & {
    referenceConcept: Pick<LaboratoryServiceSnapshot['referenceConcept'], 'code' | 'system' | 'version'>
  },
): OutpatientInvestigationPrice | undefined {
  if (service.outpatientBilling !== undefined) return service.outpatientBilling
  if (service.priceFen > 0) {
    return publishedLaboratoryOutpatientPrice({
      id: service.id,
      priceFen: service.priceFen,
      version: service.version,
    })
  }
  const priceFen = defaultSyntheticLaboratoryPriceFen(service.referenceConcept)
  return priceFen === undefined ? undefined : syntheticOutpatientInvestigationPrice(service.id, priceFen, '项目')
}

export function serviceOutpatientPrice(
  category: 'imaging' | 'pathology' | 'examination',
  serviceId: string,
): OutpatientInvestigationPrice | undefined {
  const price = Object.hasOwn(servicePrices, serviceId) ? servicePrices[serviceId] : undefined
  return price?.category === category ? syntheticOutpatientInvestigationPrice(serviceId, price.priceFen, price.unit) : undefined
}
