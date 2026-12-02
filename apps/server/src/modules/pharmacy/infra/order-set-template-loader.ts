import type { OrderSetTemplate, OrderSetTemplateId } from '@clinmesh/contracts/order-set-templates'
import {
  getDefaultDiseasePackRegistryReader,
  listHospitalGeneralLabPanels,
  loadHospitalBaselineConfig,
} from '../../hospital-catalog/index.ts'
import {
  UnknownOrderSetTemplateError,
  buildRegisteredOrderSetEntries,
  type RegisteredOrderSetTemplateEntry,
} from '../domain/order-set-template-registry.ts'
import type { PharmacyDiseasePackRegistryPort } from '../ports.ts'

export {
  UnknownOrderSetTemplateError,
  listHospitalGeneralLabPanels,
  loadHospitalBaselineConfig,
  type RegisteredOrderSetTemplateEntry,
}

export function listRegisteredOrderSetEntries(
  registry?: PharmacyDiseasePackRegistryPort,
): readonly RegisteredOrderSetTemplateEntry[] {
  const effectiveRegistry = registry ?? getDefaultDiseasePackRegistryReader()
  return buildRegisteredOrderSetEntries(
    effectiveRegistry.listEffective(),
    loadHospitalBaselineConfig().orderSets,
  )
}

export function getOrderSetTemplateEntry(
  id: OrderSetTemplateId,
  registry?: PharmacyDiseasePackRegistryPort,
): RegisteredOrderSetTemplateEntry {
  const found = listRegisteredOrderSetEntries(registry).find(entry => entry.template.id === id)
  if (found === undefined) throw new UnknownOrderSetTemplateError(id)
  return found
}

export function listOrderSetTemplates(
  registry?: PharmacyDiseasePackRegistryPort,
): readonly OrderSetTemplate[] {
  return listRegisteredOrderSetEntries(registry).map(entry => entry.template)
}

/** 组套定义由已注册专病包与院内基础层动态装配；指纹覆盖全部条目、候选与筛选规则。 */
export const orderSetTemplates: readonly OrderSetTemplate[] = Object.freeze(listOrderSetTemplates())

export function orderSetTemplate(
  id: OrderSetTemplateId,
  registry?: PharmacyDiseasePackRegistryPort,
): OrderSetTemplate {
  return getOrderSetTemplateEntry(id, registry).template
}
