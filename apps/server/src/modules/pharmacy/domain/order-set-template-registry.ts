import type { DiseasePack, EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import type { PackSourceSummary } from '@clinmesh/contracts/guideline-topics'
import {
  orderSetTemplateSchema,
  type OrderSetTemplate,
} from '@clinmesh/contracts/order-set-templates'
import { canonicalJsonHash } from './pharmacy-helpers.ts'

export class UnknownOrderSetTemplateError extends Error {
  readonly code = 'ORDER_SET_TEMPLATE_NOT_FOUND' as const
  readonly status = 404 as const

  constructor(readonly templateId: string) {
    super(`Unknown order set template: ${templateId}`)
    this.name = 'UnknownOrderSetTemplateError'
  }
}

export interface RegisteredOrderSetTemplateEntry {
  readonly ownerPack?: PackSourceSummary
  readonly template: OrderSetTemplate
}

export function toExecutableOrderSetTemplate(
  raw: NonNullable<DiseasePack['orderSets']>[number],
): OrderSetTemplate | null {
  if (
    raw.descriptionZh === undefined
    || raw.version === undefined
    || raw.scopes === undefined
    || raw.scopes.length === 0
    || raw.items.some(item => (
      item.options === undefined
      || item.rationaleZh === undefined
      || item.rules === undefined
      || item.scopes === undefined
      || item.titleEn === undefined
    ))
  ) {
    return null
  }
  const unsigned = {
    ...(raw.applicableProcedureCodes === undefined ? {} : { applicableProcedureCodes: raw.applicableProcedureCodes }),
    descriptionZh: raw.descriptionZh,
    id: raw.id,
    items: raw.items,
    scopes: raw.scopes,
    titleEn: raw.titleEn,
    titleZh: raw.titleZh,
    version: raw.version,
  }
  const parsed = orderSetTemplateSchema.safeParse({
    ...unsigned,
    fingerprint: canonicalJsonHash(unsigned),
  })
  return parsed.success ? parsed.data : null
}

/**
 * Pure assembly of executable order-set templates from effective disease packs
 * and hospital baseline order sets (zero filesystem I/O, zero L3 imports).
 */
export function buildRegisteredOrderSetEntries(
  effectivePacks: readonly EffectiveDiseasePack[],
  hospitalBaselineOrderSets: readonly NonNullable<DiseasePack['orderSets']>[number][],
): RegisteredOrderSetTemplateEntry[] {
  const entries: RegisteredOrderSetTemplateEntry[] = []
  const seenIds = new Set<string>()

  for (const effective of effectivePacks) {
    const ownerPack: PackSourceSummary = {
      packId: effective.pack.manifest.id,
      packVersion: effective.pack.manifest.version,
      titleZh: effective.pack.manifest.titleZh,
    }
    for (const rawOrderSet of effective.pack.orderSets ?? []) {
      const template = toExecutableOrderSetTemplate(rawOrderSet)
      if (template === null || seenIds.has(template.id)) continue
      seenIds.add(template.id)
      entries.push({ ownerPack, template })
    }
  }

  for (const rawOrderSet of hospitalBaselineOrderSets) {
    const template = toExecutableOrderSetTemplate(rawOrderSet)
    if (template === null || seenIds.has(template.id)) continue
    seenIds.add(template.id)
    entries.push({ template })
  }

  return entries
}
