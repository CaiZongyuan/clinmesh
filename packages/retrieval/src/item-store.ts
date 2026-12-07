import type {
  RetrievalIdentifiers,
  RetrievalItem,
  RetrievalRetentionTier,
} from '@clinmesh/contracts/retrieval'
import { computeCanonicalKey, normalizeIdentifiers } from './fusion.ts'
import type { ItemStorePort } from './types.ts'

/**
 * Lightweight in-memory ItemStorePort for standalone tests, CLI usage, and benchmarks.
 * Production server uses SQLite-backed `RetrievalRepository`.
 */
export class InMemoryItemStore implements ItemStorePort {
  readonly #byWorkspace = new Map<string, Map<string, RetrievalItem>>()

  #bucket(workspaceId: string): Map<string, RetrievalItem> {
    let map = this.#byWorkspace.get(workspaceId)
    if (!map) {
      map = new Map()
      this.#byWorkspace.set(workspaceId, map)
    }
    return map
  }

  findByCanonicalOrId(
    workspaceId: string,
    lookup: {
      readonly id?: string | undefined
      readonly canonicalKey?: string | undefined
      readonly identifiers?: RetrievalIdentifiers | undefined
    },
  ): RetrievalItem | undefined {
    const bucket = this.#bucket(workspaceId)
    if (lookup.id) {
      const byId = bucket.get(lookup.id)
      if (byId) return byId
    }
    const targetCanonical = lookup.canonicalKey
      ?? (lookup.identifiers ? computeCanonicalKey({ identifiers: lookup.identifiers, title: '' }) : undefined)
    const normIds = lookup.identifiers ? normalizeIdentifiers(lookup.identifiers) : undefined

    for (const item of bucket.values()) {
      if (targetCanonical && item.canonicalKey === targetCanonical) return item
      if (normIds?.doi && item.identifiers.doi === normIds.doi) return item
      if (normIds?.pmid && item.identifiers.pmid === normIds.pmid) return item
      if (normIds?.pmcid && item.identifiers.pmcid === normIds.pmcid) return item
      if (normIds?.nctId && item.identifiers.nctId === normIds.nctId) return item
      if (normIds?.setId && item.identifiers.setId === normIds.setId) return item
    }
    return undefined
  }

  upsert(item: RetrievalItem): RetrievalItem {
    this.#bucket(item.workspaceId).set(item.id, item)
    return item
  }

  list(
    workspaceId: string,
    options: { readonly limit?: number | undefined; readonly retention?: RetrievalRetentionTier | undefined } = {},
  ): readonly RetrievalItem[] {
    const items = [...this.#bucket(workspaceId).values()]
      .filter(item => (!options.retention ? true : item.retention === options.retention))
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return items.slice(0, options.limit ?? 100)
  }
}
