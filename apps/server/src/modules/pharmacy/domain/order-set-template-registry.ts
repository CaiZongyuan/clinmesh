import type { DiseasePack, EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import type { PackSourceSummary } from '@clinmesh/contracts/guideline-topics'
import {
  orderSetTemplateSchema,
  type OrderSetTemplate,
  type OrderSetDraftItem,
} from '@clinmesh/contracts/order-set-templates'
import { canonicalJsonHash, dedupeOrderSetReasons } from './pharmacy-helpers.ts'
import { orderSetDisposition } from '@clinmesh/core/order-set-screening'

export function combinePackItems(
  groups: readonly { packId?: string | undefined; items: OrderSetDraftItem[] }[],
  returnedTemplates: 'all' | 'single' = 'all',
) {
  const matches = new Map<string, Array<{ packId: string; item: OrderSetDraftItem }>>()
  const key = (item: OrderSetDraftItem) => JSON.stringify([item.key, item.kind, item.matchedCatalogId])
  for (const { packId, items } of groups) {
    if (!packId) continue
    for (const item of items) {
      if (!item.matchedCatalogId) continue
      const list = matches.get(key(item)) ?? []
      list.push({ packId, item })
      matches.set(key(item), list)
    }
  }
  return groups.map(({ packId, items }) => items.map((item): OrderSetDraftItem => {
    const peers = matches.get(key(item))
    if (!packId || !peers?.some(peer => peer.packId !== packId)) return item
    const reasons = peers.flatMap(peer => peer.item.reasons)
    const variants = new Set(peers.flatMap(peer => peer.item.candidate ? [canonicalJsonHash(peer.item.candidate)] : []))
    if (variants.size > 1) {
      reasons.push({ code: 'conflicting-pack-item', severity: 'exclude', messageZh: '不同专病包对同一条目的参数不一致，须核对后另行选择。',
        sourceReference: null, threshold: null, observedValue: null })
    } else if (returnedTemplates === 'all' && peers[0]!.item !== item && !reasons.some(reason => reason.severity === 'exclude')) {
      reasons.push({ code: 'duplicate-pack-item', severity: 'skip', messageZh: '相同目的与目录条目已在另一专病包中列出。',
        sourceReference: null, threshold: null, observedValue: null })
    }
    const disposition = orderSetDisposition(reasons)
    const rank = { exclude: 0, unavailable: 1, skip: 2, 'pending-verification': 3, caution: 4 }
    const evidence = dedupeOrderSetReasons(reasons.sort((left, right) => rank[left.severity] - rank[right.severity]))
    return { ...item, reasons: evidence, disposition, candidate: disposition === 'ready' || disposition === 'needs-review' ? item.candidate : null }
  }))
}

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
