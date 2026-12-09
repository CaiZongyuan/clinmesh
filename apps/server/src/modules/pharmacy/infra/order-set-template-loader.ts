import type { OrderSetTemplate, OrderSetTemplateId } from '@clinmesh/contracts/order-set-templates'
import {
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

/**
 * 仅通过注册服务端口读取专病包组套（由注册服务统一按 `(namespace, packId, version, contentHash)` 缓存），并叠合医院基础层组套。
 * 当 `clinical-evidence` 关闭（未注入 `registry`）时，仅返回医院基础层组套，不再从磁盘直读专病包。
 */
export function listRegisteredOrderSetEntries(
  registry?: PharmacyDiseasePackRegistryPort,
): readonly RegisteredOrderSetTemplateEntry[] {
  const baselineEntries = buildRegisteredOrderSetEntries([], loadHospitalBaselineConfig().orderSets)
  if (registry === undefined) {
    return baselineEntries
  }
  const entries: RegisteredOrderSetTemplateEntry[] = []
  const seenIds = new Set<string>()
  for (const effective of registry.listEffective()) {
    const packEntries = registry.getOrComputeDerived !== undefined
      ? registry.getOrComputeDerived('pharmacy:order-sets', effective, item => (
          Object.freeze(buildRegisteredOrderSetEntries([item], []))
        ))
      : buildRegisteredOrderSetEntries([effective], [])
    for (const entry of packEntries) {
      if (seenIds.has(entry.template.id)) continue
      seenIds.add(entry.template.id)
      entries.push(entry)
    }
  }
  for (const entry of baselineEntries) {
    if (seenIds.has(entry.template.id)) continue
    seenIds.add(entry.template.id)
    entries.push(entry)
  }
  return entries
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

export function orderSetTemplate(
  id: OrderSetTemplateId,
  registry?: PharmacyDiseasePackRegistryPort,
): OrderSetTemplate {
  return getOrderSetTemplateEntry(id, registry).template
}
