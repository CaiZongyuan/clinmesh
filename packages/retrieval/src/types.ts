import type {
  ContentRights,
  RetrievalIdentifiers,
  RetrievalItem,
  RetrievalItemKind,
  RetrievalProviderId,
  RetrievalRetentionTier,
  RetrievalSection,
} from '@clinmesh/contracts/retrieval'

export interface RetrievalFetchInit extends Omit<RequestInit, 'signal'> {
  readonly signal?: AbortSignal | null | undefined
}

export type FetchLike = (input: string | URL, init?: RetrievalFetchInit) => Promise<Response>

export interface RetrievalBlobStoreLike {
  put(content: Uint8Array | Buffer | string): Promise<{ readonly sha256: string; readonly byteLength: number }>
  get?(sha256: string): Promise<Uint8Array | null>
}

export interface SearchIndexDocument {
  readonly itemId: string
  readonly workspaceId: string
  readonly kind: RetrievalItemKind
  readonly providerId: RetrievalProviderId
  readonly title: string
  readonly abstract: string
  readonly bodyText: string
  readonly journal?: string | undefined
  readonly authorsText?: string | undefined
  readonly identifiersText?: string | undefined
  readonly jurisdiction: string
  readonly retention: RetrievalRetentionTier
  readonly retractionStatus: 'active' | 'corrected' | 'retracted'
  readonly publishedAt?: string | undefined
  readonly updatedAt: string
}

export interface SearchIndexQuery {
  readonly workspaceId: string
  readonly query: string
  readonly limit: number
  readonly kinds?: readonly RetrievalItemKind[] | undefined
  readonly providerIds?: readonly RetrievalProviderId[] | undefined
  readonly retentions?: readonly RetrievalRetentionTier[] | undefined
  readonly excludeRetracted?: boolean | undefined
}

export interface SearchIndexHit {
  readonly itemId: string
  readonly score: number
  readonly snippet: string
  readonly kind: RetrievalItemKind
  readonly providerId: RetrievalProviderId
  readonly retention: RetrievalRetentionTier
}

/**
 * Pluggable local search index boundary.
 * V1 ships with `SqliteFtsSearchIndex` (`better-sqlite3` FTS5); future vector/hybrid
 * adapters (`sqlite-vec` / `Zvec` / `LanceDB`) implement this exact port for fair benchmarking.
 */
export interface SearchIndexPort {
  readonly engineName: string
  upsert(doc: SearchIndexDocument): void
  upsertBatch(docs: readonly SearchIndexDocument[]): void
  remove(workspaceId: string, itemId: string): void
  search(query: SearchIndexQuery): SearchIndexHit[]
  count(workspaceId?: string): number
  clear(workspaceId?: string): void
  close(): void
}

export interface RetrievalCandidate {
  readonly kind: RetrievalItemKind
  readonly providerId: RetrievalProviderId
  readonly title: string
  readonly englishTitle?: string | undefined
  readonly abstract: string
  readonly takeaway?: string | undefined
  readonly keyMetrics?: readonly { readonly value: string; readonly label: string }[] | undefined
  readonly authors: readonly string[]
  readonly journal?: string | undefined
  readonly publishedAt?: string | undefined
  readonly url?: string | undefined
  readonly identifiers: RetrievalIdentifiers
  readonly jurisdiction: string
  readonly fullTextSections?: readonly RetrievalSection[] | undefined
  readonly retractionStatus?: 'active' | 'corrected' | 'retracted' | undefined
  readonly isPreprint?: boolean | undefined
  readonly publishedVersionDoi?: string | undefined
  readonly citationCount?: number | undefined
  readonly rights: ContentRights
  readonly metadata?: Record<string, unknown> | undefined
}

export interface ProviderCapabilities {
  readonly search: boolean
  readonly fetch: boolean
  readonly sync: boolean
  readonly discover: boolean
  readonly citations?: boolean | undefined
  readonly retractionCheck?: boolean | undefined
}

export interface ProviderRuntimeConfig {
  readonly enabled: boolean
  readonly mailto?: string | undefined
  readonly apiKey?: string | undefined
  readonly baseUrl?: string | undefined
  readonly allowedDomains?: readonly string[] | undefined
  readonly minIntervalMs?: number | undefined
}

export interface ProviderCallContext {
  readonly fetchImpl: FetchLike
  readonly config: ProviderRuntimeConfig
  readonly now: () => Date
  readonly signal?: AbortSignal | undefined
}

export interface ProviderSearchInput {
  readonly query: string
  readonly limit: number
  readonly preferredJournals?: readonly string[] | undefined
  readonly meshTerms?: readonly string[] | undefined
  readonly sinceDate?: string | undefined
}

export interface ProviderSearchOutcome {
  readonly status: 'ok' | 'skipped' | 'error'
  readonly candidates: readonly RetrievalCandidate[]
  readonly message?: string | undefined
}

export interface ProviderFetchInput {
  readonly identifiers: RetrievalIdentifiers
  readonly url?: string | undefined
  readonly title?: string | undefined
}

export interface ProviderFetchOutcome {
  readonly status: 'ok' | 'not-found' | 'error'
  readonly candidate?: RetrievalCandidate | undefined
  readonly fullTextSections?: readonly RetrievalSection[] | undefined
  readonly rawContent?: string | undefined
  readonly rawContentType?: string | undefined
  readonly rights?: ContentRights | undefined
  readonly message?: string | undefined
}

export interface ProviderSyncInput {
  readonly stableKey: string
  readonly config: Record<string, unknown>
  readonly cursor: string | null
  readonly etag: string | null
  readonly lastModified: string | null
  readonly sinceWatermark: string | null
  readonly limit: number
}

export interface ProviderSyncOutcome {
  readonly status: 'ok' | 'not-modified' | 'error'
  readonly candidates: readonly RetrievalCandidate[]
  readonly nextCursor: string | null
  readonly nextEtag: string | null
  readonly nextLastModified: string | null
  readonly watermark: string | null
  readonly hasMore: boolean
  readonly message?: string | undefined
}

export interface DiscoveredSourceCandidate {
  readonly kind: 'journal' | 'rss' | 'topic-query' | 'clinical-feed'
  readonly providerId: RetrievalProviderId
  readonly name: string
  readonly stableKey: string
  readonly issn?: string | undefined
  readonly feedUrl?: string | undefined
  readonly description?: string | undefined
}

export interface RetrievalProvider {
  readonly id: RetrievalProviderId
  readonly capabilities: ProviderCapabilities
  search?(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome>
  fetch?(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome>
  sync?(input: ProviderSyncInput, ctx: ProviderCallContext): Promise<ProviderSyncOutcome>
  discover?(query: string, ctx: ProviderCallContext): Promise<readonly DiscoveredSourceCandidate[]>
  fetchRelated?(identifiers: RetrievalIdentifiers, ctx: ProviderCallContext): Promise<readonly RetrievalCandidate[]>
}

export interface GuidelineCorpusAdapter {
  isAvailable(): boolean
  sourceCount(): number
  search(query: string, options?: { readonly limit?: number | undefined }): readonly {
    readonly id: string
    readonly title: string
    readonly publisher: string
    readonly version: string
    readonly locator: string
    readonly text: string
    readonly url?: string | undefined
    readonly licenseId?: string | undefined
    readonly licenseUsage?: string | undefined
    readonly publishedAt?: string | undefined
  }[]
}

export interface ItemStorePort {
  findByCanonicalOrId(workspaceId: string, lookup: {
    readonly id?: string | undefined
    readonly canonicalKey?: string | undefined
    readonly identifiers?: RetrievalIdentifiers | undefined
  }): RetrievalItem | undefined
  upsert(item: RetrievalItem): RetrievalItem
  list(workspaceId: string, options?: { readonly limit?: number | undefined; readonly retention?: RetrievalRetentionTier | undefined }): readonly RetrievalItem[]
}

export class PoliteRateLimiter {
  #lastRequestAt = 0
  #queue: Promise<void> = Promise.resolve()

  async wait(minIntervalMs: number): Promise<void> {
    if (minIntervalMs <= 0) return
    const turn = this.#queue.then(async () => {
      const now = Date.now()
      const elapsed = now - this.#lastRequestAt
      if (elapsed < minIntervalMs) {
        await new Promise<void>(resolve => setTimeout(resolve, minIntervalMs - elapsed))
      }
      this.#lastRequestAt = Date.now()
    })
    this.#queue = turn.catch(() => undefined)
    await turn
  }
}
