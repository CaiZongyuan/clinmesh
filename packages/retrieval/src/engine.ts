import { createHash } from 'node:crypto'
import type { PolicyEnforcementMode } from '@clinmesh/contracts/data-policy'
import {
  buildDefaultContentRights,
  evaluateContentRights,
  type ContentRightsEvaluationResult,
  type RetrievalIdentifiers,
  type RetrievalItem,
  type RetrievalProviderId,
  type RetrievalProviderStatus,
  type RetrievalRetentionTier,
  type RetrievalSearchHit,
  type RetrievalSearchRequest,
  type RetrievalSearchResponse,
  type SearchSourceProviderSetting,
} from '@clinmesh/contracts/retrieval'
import { TwoTierResultCache, type PersistentCacheBackend } from './cache.ts'
import {
  computeCanonicalKey,
  detectSmartSearchInput,
  fuseRankedHitsRrf,
  normalizeIdentifiers,
} from './fusion.ts'
import {
  createDefaultRetrievalProviders,
  DEFAULT_SEARCH_SOURCE_CATALOG,
  MeshProvider,
} from './providers/index.ts'
import type {
  DiscoveredSourceCandidate,
  FetchLike,
  GuidelineCorpusAdapter,
  ItemStorePort,
  ProviderCallContext,
  ProviderRuntimeConfig,
  ProviderSyncOutcome,
  RetrievalBlobStoreLike,
  RetrievalCandidate,
  RetrievalProvider,
  SearchIndexDocument,
  SearchIndexPort,
} from './types.ts'

const CACHE_TTL_MS = {
  search: 15 * 60_000,
  fetch: 6 * 60 * 60_000,
  related: 24 * 60 * 60_000,
} as const

export interface RetrievalEngineOptions {
  readonly index: SearchIndexPort
  readonly itemStore: ItemStorePort
  readonly cacheBackend?: PersistentCacheBackend | undefined
  readonly blobStore?: RetrievalBlobStoreLike | undefined
  readonly guidelineCorpus?: GuidelineCorpusAdapter | undefined
  readonly providers?: Map<RetrievalProviderId, RetrievalProvider> | undefined
  readonly fetchImpl?: FetchLike | undefined
  readonly now?: (() => Date) | undefined
  readonly getProviderConfigs?: ((workspaceId: string) => ReadonlyMap<RetrievalProviderId, ProviderRuntimeConfig>) | undefined
  readonly getProviderSettings?: ((workspaceId: string) => readonly SearchSourceProviderSetting[]) | undefined
  readonly getEnforcementMode?: ((workspaceId: string) => PolicyEnforcementMode) | undefined
}

export interface RetrievalFetchRequest {
  readonly workspaceId: string
  readonly itemId?: string | undefined
  readonly identifiers?: RetrievalIdentifiers | undefined
  readonly url?: string | undefined
  readonly providerId?: RetrievalProviderId | undefined
  readonly title?: string | undefined
}

export interface RetrievalFetchResult {
  readonly item: RetrievalItem
  readonly rawContent?: string | undefined
  readonly rawContentType?: string | undefined
  readonly fromCache: boolean
}

export interface RetrievalRetainRequest {
  readonly workspaceId: string
  readonly itemId?: string | undefined
  readonly item?: RetrievalItem | undefined
  readonly identifiers?: RetrievalIdentifiers | undefined
  readonly url?: string | undefined
  readonly rawContent?: string | undefined
  readonly enforcementMode?: PolicyEnforcementMode | undefined
}

export interface RetrievalRetainResult {
  readonly retained: boolean
  readonly item: RetrievalItem
  readonly rightsDecision: ContentRightsEvaluationResult
}

export interface RetrievalGetSectionResult {
  readonly item: RetrievalItem
  readonly locator: string
  readonly heading: string
  readonly text: string
}

export interface SyncSourceRequest {
  readonly workspaceId: string
  readonly providerId: RetrievalProviderId
  readonly stableKey: string
  readonly config: Record<string, unknown>
  readonly cursor: string | null
  readonly etag: string | null
  readonly lastModified: string | null
  readonly sinceWatermark: string | null
  readonly limit?: number | undefined
}

export interface SyncSourceResult {
  readonly outcome: ProviderSyncOutcome
  readonly items: readonly RetrievalItem[]
  readonly newItemIds: readonly string[]
  readonly updatedItemIds: readonly string[]
}

function deterministicItemId(canonicalKey: string): string {
  const hash = createHash('sha256').update(canonicalKey).digest('hex').slice(0, 16)
  return `ret_${hash}`
}

function retentionRank(tier: RetrievalRetentionTier): number {
  if (tier === 'retained') return 3
  if (tier === 'cached') return 2
  return 1
}

function itemToIndexDocument(item: RetrievalItem): SearchIndexDocument {
  const bodyText = item.fullTextSections.map(s => `${s.heading}\n${s.text}`).join('\n\n')
  const identifiersText = Object.values(item.identifiers)
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ')
  return {
    itemId: item.id,
    workspaceId: item.workspaceId,
    kind: item.kind,
    providerId: item.providerId,
    title: item.title,
    abstract: item.abstract,
    bodyText,
    journal: item.journal,
    authorsText: item.authors.join(' '),
    identifiersText,
    jurisdiction: item.jurisdiction,
    retention: item.retention,
    retractionStatus: item.retractionStatus,
    publishedAt: item.publishedAt,
    updatedAt: item.updatedAt,
  }
}

function providerDisplayName(id: RetrievalProviderId): string {
  const found = DEFAULT_SEARCH_SOURCE_CATALOG.find(item => item.providerId === id)
  return found?.nameZh ?? id
}

function mergeCandidateIntoItem(
  workspaceId: string,
  candidate: RetrievalCandidate,
  existing: RetrievalItem | undefined,
  nowIso: string,
  targetRetention: RetrievalRetentionTier,
  sourceId?: string,
): RetrievalItem {
  const normalizedIds = normalizeIdentifiers({
    ...(existing?.identifiers ?? {}),
    ...candidate.identifiers,
  })
  const canonicalKey = computeCanonicalKey({
    identifiers: normalizedIds,
    title: candidate.title || existing?.title || 'Untitled',
    kind: candidate.kind,
  })
  const id = existing?.id ?? deterministicItemId(canonicalKey)
  const retention: RetrievalRetentionTier = existing && retentionRank(existing.retention) > retentionRank(targetRetention)
    ? existing.retention
    : targetRetention

  const sections = candidate.fullTextSections && candidate.fullTextSections.length > 0
    ? [...candidate.fullTextSections]
    : (existing?.fullTextSections ?? [])

  const retractionStatus = candidate.retractionStatus === 'retracted' || existing?.retractionStatus === 'retracted'
    ? 'retracted'
    : (candidate.retractionStatus === 'corrected' || existing?.retractionStatus === 'corrected'
        ? 'corrected'
        : 'active')

  return {
    id,
    workspaceId,
    kind: candidate.kind,
    title: candidate.title || existing?.title || 'Untitled',
    ...(candidate.englishTitle || existing?.englishTitle
      ? { englishTitle: candidate.englishTitle ?? existing?.englishTitle }
      : {}),
    abstract: candidate.abstract.length >= (existing?.abstract.length ?? 0)
      ? candidate.abstract
      : (existing?.abstract ?? ''),
    ...(candidate.takeaway || existing?.takeaway ? { takeaway: candidate.takeaway ?? existing?.takeaway } : {}),
    keyMetrics: candidate.keyMetrics && candidate.keyMetrics.length > 0
      ? [...candidate.keyMetrics]
      : (existing?.keyMetrics ?? []),
    authors: candidate.authors.length > 0 ? [...candidate.authors] : (existing?.authors ?? []),
    ...(candidate.journal || existing?.journal ? { journal: candidate.journal ?? existing?.journal } : {}),
    ...(candidate.publishedAt || existing?.publishedAt ? { publishedAt: candidate.publishedAt ?? existing?.publishedAt } : {}),
    ...(candidate.url || existing?.url ? { url: candidate.url ?? existing?.url } : {}),
    identifiers: normalizedIds,
    canonicalKey,
    providerId: existing?.retention === 'retained' ? existing.providerId : candidate.providerId,
    ...(sourceId || existing?.sourceId ? { sourceId: sourceId ?? existing?.sourceId } : {}),
    jurisdiction: candidate.jurisdiction || existing?.jurisdiction || 'Global',
    retention,
    indexedInFts5: existing?.indexedInFts5 ?? false,
    ...(existing?.blobSha256 ? { blobSha256: existing.blobSha256 } : {}),
    fullTextSections: sections,
    retractionStatus,
    isPreprint: candidate.isPreprint ?? existing?.isPreprint ?? false,
    ...(candidate.publishedVersionDoi || existing?.publishedVersionDoi
      ? { publishedVersionDoi: candidate.publishedVersionDoi ?? existing?.publishedVersionDoi }
      : {}),
    ...(candidate.citationCount !== undefined || existing?.citationCount !== undefined
      ? { citationCount: candidate.citationCount ?? existing?.citationCount }
      : {}),
    rights: candidate.rights ?? existing?.rights ?? buildDefaultContentRights({}),
    metadata: {
      ...(existing?.metadata ?? {}),
      ...(candidate.metadata ?? {}),
    },
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  }
}

export class RetrievalEngine {
  readonly #index: SearchIndexPort
  readonly #itemStore: ItemStorePort
  readonly #cache: TwoTierResultCache
  readonly #blobStore: RetrievalBlobStoreLike | undefined
  readonly #providers: Map<RetrievalProviderId, RetrievalProvider>
  readonly #fetchImpl: FetchLike
  readonly #now: () => Date
  readonly #getProviderConfigs: ((workspaceId: string) => ReadonlyMap<RetrievalProviderId, ProviderRuntimeConfig>) | undefined
  readonly #getProviderSettings: ((workspaceId: string) => readonly SearchSourceProviderSetting[]) | undefined
  readonly #getEnforcementMode: ((workspaceId: string) => PolicyEnforcementMode) | undefined

  constructor(options: RetrievalEngineOptions) {
    this.#index = options.index
    this.#itemStore = options.itemStore
    this.#blobStore = options.blobStore
    this.#fetchImpl = options.fetchImpl ?? ((input, init) => {
      if (!init) return fetch(input)
      const { signal, ...rest } = init
      return fetch(input, signal === undefined ? rest : { ...rest, signal })
    })
    this.#now = options.now ?? (() => new Date())
    this.#cache = new TwoTierResultCache({
      persistent: options.cacheBackend,
      now: () => this.#now().getTime(),
    })
    this.#providers = options.providers ?? createDefaultRetrievalProviders({
      guidelineCorpus: options.guidelineCorpus,
    })
    this.#getProviderConfigs = options.getProviderConfigs
    this.#getProviderSettings = options.getProviderSettings
    this.#getEnforcementMode = options.getEnforcementMode
  }

  get cacheStats() {
    return this.#cache.getStats()
  }

  get indexEngineName(): string {
    return this.#index.engineName
  }

  get indexedDocumentCount(): number {
    return this.#index.count()
  }

  #resolveProviderSettings(workspaceId: string): readonly SearchSourceProviderSetting[] {
    return this.#getProviderSettings?.(workspaceId) ?? DEFAULT_SEARCH_SOURCE_CATALOG
  }

  #resolveCallContext(workspaceId: string, providerId: RetrievalProviderId, signal?: AbortSignal): ProviderCallContext {
    const map = this.#getProviderConfigs?.(workspaceId)
    const configured = map?.get(providerId)
    const fallbackSetting = this.#resolveProviderSettings(workspaceId).find(s => s.providerId === providerId)
    return {
      fetchImpl: this.#fetchImpl,
      now: this.#now,
      signal,
      config: configured ?? {
        enabled: fallbackSetting?.enabled ?? true,
        mailto: fallbackSetting?.mailto,
        baseUrl: fallbackSetting?.baseUrl,
        allowedDomains: fallbackSetting?.allowedDomains,
      },
    }
  }

  #selectProvidersForSearch(
    workspaceId: string,
    request: RetrievalSearchRequest,
  ): RetrievalProviderId[] {
    const settings = this.#resolveProviderSettings(workspaceId)
    const byId = new Map(settings.map(s => [s.providerId, s]))

    if (request.providers && request.providers.length > 0) {
      return request.providers.filter((id) => {
        const provider = this.#providers.get(id)
        const setting = byId.get(id)
        return Boolean(provider?.capabilities.search) && (setting ? setting.enabled : true)
      })
    }

    if (request.mode === 'fast') {
      return ['local-library', 'local-guidelines'].filter((id) => {
        const setting = byId.get(id as RetrievalProviderId)
        return setting ? setting.enabled && setting.scenarios[request.scenario] : true
      }) as RetrievalProviderId[]
    }

    const candidates = settings
      .filter((s) => {
        if (!s.enabled) return false
        if (!s.scenarios[request.scenario]) return false
        const provider = this.#providers.get(s.providerId)
        return Boolean(provider?.capabilities.search)
      })
      .toSorted((a, b) => b.priority - a.priority)
      .map(s => s.providerId)

    if (request.mode === 'balanced') {
      // Balanced hits local + top fast clinical/academic APIs
      return candidates.slice(0, 6)
    }

    // Deep searches all enabled providers for the scenario
    return candidates
  }

  async search(
    workspaceId: string,
    rawRequest: RetrievalSearchRequest,
    signal?: AbortSignal,
  ): Promise<RetrievalSearchResponse> {
    const startedAt = this.#now().getTime()
    const nowIso = this.#now().toISOString()
    const smart = detectSmartSearchInput(rawRequest.query)

    // Direct identifier lookup when doctor pastes a DOI / PMID / PMCID / NCT
    if (smart.kind === 'doi' || smart.kind === 'pmid' || smart.kind === 'pmcid' || smart.kind === 'nct') {
      const identifiers: RetrievalIdentifiers = {
        ...(smart.kind === 'doi' ? { doi: smart.value } : {}),
        ...(smart.kind === 'pmid' ? { pmid: smart.value } : {}),
        ...(smart.kind === 'pmcid' ? { pmcid: smart.value } : {}),
        ...(smart.kind === 'nct' ? { nctId: smart.value } : {}),
      }
      const fetched = await this.fetch({ workspaceId, identifiers }, signal).catch(() => null)
      if (fetched) {
        const hit: RetrievalSearchHit = {
          itemId: fetched.item.id,
          kind: fetched.item.kind,
          title: fetched.item.title,
          snippet: fetched.item.abstract.slice(0, 320),
          ...(fetched.item.takeaway ? { takeaway: fetched.item.takeaway } : {}),
          keyMetrics: fetched.item.keyMetrics,
          locator: fetched.item.fullTextSections[0]?.locator ?? fetched.item.canonicalKey,
          providerId: fetched.item.providerId,
          sourceName: providerDisplayName(fetched.item.providerId),
          ...(fetched.item.journal ? { journal: fetched.item.journal } : {}),
          ...(fetched.item.publishedAt ? { publishedAt: fetched.item.publishedAt } : {}),
          ...(fetched.item.url ? { url: fetched.item.url } : {}),
          jurisdiction: fetched.item.jurisdiction,
          retention: fetched.item.retention,
          rights: fetched.item.rights,
          retractionStatus: fetched.item.retractionStatus,
          isPreprint: fetched.item.isPreprint,
          score: 1,
          rank: 1,
          identifiers: fetched.item.identifiers,
          retrievedAt: nowIso,
        }
        return {
          query: rawRequest.query,
          expandedTerms: [],
          mode: rawRequest.mode,
          scenario: rawRequest.scenario,
          hits: [hit],
          providerStatuses: [{
            providerId: fetched.item.providerId,
            status: fetched.fromCache ? 'cached' : 'ok',
            count: 1,
            latencyMs: Math.max(0, this.#now().getTime() - startedAt),
          }],
          totalLatencyMs: Math.max(0, this.#now().getTime() - startedAt),
          searchedAt: nowIso,
        }
      }
    }

    const meshProvider = this.#providers.get('mesh') as MeshProvider | undefined
    const shouldExpandMesh = rawRequest.includeMeshExpansion ?? (rawRequest.mode !== 'fast')
    const expandedTerms = shouldExpandMesh && meshProvider
      ? meshProvider.expandClinicalTerms(rawRequest.query)
      : []

    const selectedProviders = this.#selectProvidersForSearch(workspaceId, rawRequest)
    const providerStatuses: RetrievalProviderStatus[] = []
    const rankedLists: RetrievalSearchHit[][] = []

    // 1. Always search local FTS5 index first when `local-library` is enabled
    if (selectedProviders.includes('local-library') || rawRequest.mode === 'fast') {
      const localStart = this.#now().getTime()
      const ftsHits = this.#index.search({
        workspaceId,
        query: [rawRequest.query, ...expandedTerms.slice(0, 2)].join(' '),
        limit: rawRequest.limit,
        kinds: rawRequest.kinds,
      })
      const mappedLocal: RetrievalSearchHit[] = []
      for (const hit of ftsHits) {
        const item = this.#itemStore.findByCanonicalOrId(workspaceId, { id: hit.itemId })
        if (!item) continue
        mappedLocal.push({
          itemId: item.id,
          kind: item.kind,
          title: item.title,
          snippet: hit.snippet,
          ...(item.takeaway ? { takeaway: item.takeaway } : {}),
          keyMetrics: item.keyMetrics,
          locator: item.fullTextSections[0]?.locator ?? item.canonicalKey,
          providerId: item.providerId,
          sourceName: providerDisplayName(item.providerId),
          ...(item.journal ? { journal: item.journal } : {}),
          ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
          ...(item.url ? { url: item.url } : {}),
          jurisdiction: item.jurisdiction,
          retention: item.retention,
          rights: item.rights,
          retractionStatus: item.retractionStatus,
          isPreprint: item.isPreprint,
          score: hit.score,
          rank: mappedLocal.length + 1,
          identifiers: item.identifiers,
          retrievedAt: nowIso,
        })
      }
      if (mappedLocal.length > 0) rankedLists.push(mappedLocal)
      providerStatuses.push({
        providerId: 'local-library',
        status: 'ok',
        count: mappedLocal.length,
        latencyMs: Math.max(0, this.#now().getTime() - localStart),
      })
    }

    // 2. Query selected providers in parallel (using L1/L2 cache + Singleflight for external APIs)
    const remoteOrCorpusProviders = selectedProviders.filter(id => id !== 'local-library')
    const providerRuns = await Promise.all(
      remoteOrCorpusProviders.map(async (providerId) => {
        const provider = this.#providers.get(providerId)
        if (!provider?.search) return null
        const pStart = this.#now().getTime()
        const ctx = this.#resolveCallContext(workspaceId, providerId, signal)
        const queryForProvider = providerId === 'local-guidelines'
          ? rawRequest.query
          : (expandedTerms.length > 0 && /[\u4e00-\u9fff]/.test(rawRequest.query)
              ? expandedTerms.slice(0, 3).join(' ')
              : rawRequest.query)

        const cacheKey = TwoTierResultCache.buildKey(`search:${providerId}`, 'v1', {
          q: queryForProvider.toLowerCase().trim(),
          limit: rawRequest.limit,
          mesh: expandedTerms.slice(0, 3),
        })

        const isLocalProvider = providerId === 'local-guidelines' || providerId === 'zotero-local'
        const computed = isLocalProvider
          ? {
              value: await provider.search({ query: queryForProvider, limit: rawRequest.limit, meshTerms: expandedTerms }, ctx),
              cacheHit: 'miss' as const,
            }
          : await this.#cache.getOrCompute(
              cacheKey,
              CACHE_TTL_MS.search,
              () => provider.search!({ query: queryForProvider, limit: rawRequest.limit, meshTerms: expandedTerms }, ctx),
              outcome => outcome.status === 'ok',
            )

        const outcome = computed.value
        const latencyMs = Math.max(0, this.#now().getTime() - pStart)

        if (outcome.status !== 'ok') {
          return {
            status: {
              providerId,
              status: outcome.status,
              count: 0,
              latencyMs,
              ...(outcome.message ? { message: outcome.message } : {}),
            } satisfies RetrievalProviderStatus,
            hits: [] as RetrievalSearchHit[],
          }
        }

        const hits: RetrievalSearchHit[] = []
        for (const candidate of outcome.candidates) {
          if (rawRequest.kinds && rawRequest.kinds.length > 0 && !rawRequest.kinds.includes(candidate.kind)) {
            continue
          }
          const canonicalKey = computeCanonicalKey({
            identifiers: candidate.identifiers,
            title: candidate.title,
            kind: candidate.kind,
          })
          const existing = this.#itemStore.findByCanonicalOrId(workspaceId, {
            canonicalKey,
            identifiers: candidate.identifiers,
          })
          const saved = this.#itemStore.upsert(
            mergeCandidateIntoItem(
              workspaceId,
              candidate,
              existing,
              nowIso,
              providerId === 'local-guidelines' ? 'retained' : 'reference-only',
            ),
          )
          hits.push({
            itemId: saved.id,
            kind: saved.kind,
            title: saved.title,
            snippet: (saved.abstract || saved.title).slice(0, 320),
            ...(saved.takeaway ? { takeaway: saved.takeaway } : {}),
            keyMetrics: saved.keyMetrics,
            locator: saved.fullTextSections[0]?.locator ?? saved.canonicalKey,
            providerId: candidate.providerId,
            sourceName: providerDisplayName(candidate.providerId),
            ...(saved.journal ? { journal: saved.journal } : {}),
            ...(saved.publishedAt ? { publishedAt: saved.publishedAt } : {}),
            ...(saved.url ? { url: saved.url } : {}),
            jurisdiction: saved.jurisdiction,
            retention: saved.retention,
            rights: saved.rights,
            retractionStatus: saved.retractionStatus,
            isPreprint: saved.isPreprint,
            score: 1 / (hits.length + 1),
            rank: hits.length + 1,
            identifiers: saved.identifiers,
            retrievedAt: nowIso,
          })
        }

        return {
          status: {
            providerId,
            status: computed.cacheHit === 'miss' ? 'ok' : 'cached',
            count: hits.length,
            latencyMs,
          } satisfies RetrievalProviderStatus,
          hits,
        }
      }),
    )

    for (const run of providerRuns) {
      if (!run) continue
      providerStatuses.push(run.status)
      if (run.hits.length > 0) rankedLists.push(run.hits)
    }

    const fused = fuseRankedHitsRrf(rankedLists, { limit: rawRequest.limit })
    return {
      query: rawRequest.query,
      expandedTerms,
      mode: rawRequest.mode,
      scenario: rawRequest.scenario,
      hits: fused,
      providerStatuses,
      totalLatencyMs: Math.max(0, this.#now().getTime() - startedAt),
      searchedAt: nowIso,
    }
  }

  /**
   * Fetches structured metadata / OA full text for an item, moving it into the `cached` tier.
   */
  async fetch(request: RetrievalFetchRequest, signal?: AbortSignal): Promise<RetrievalFetchResult> {
    const existing = this.#itemStore.findByCanonicalOrId(request.workspaceId, {
      id: request.itemId,
      identifiers: request.identifiers,
    })

    const identifiers = normalizeIdentifiers({
      ...(existing?.identifiers ?? {}),
      ...(request.identifiers ?? {}),
    })
    const targetUrl = request.url ?? existing?.url

    // Fast path: already retained with full text sections
    if (existing && existing.retention === 'retained' && existing.fullTextSections.length > 0) {
      return { item: existing, fromCache: true }
    }

    // Determine provider order by identifier type
    const order: RetrievalProviderId[] = []
    if (request.providerId) order.push(request.providerId)
    if (identifiers.pmcid) order.push('europe-pmc')
    if (identifiers.doi) order.push('europe-pmc', 'crossref', 'unpaywall')
    if (identifiers.pmid) order.push('pubmed', 'europe-pmc')
    if (identifiers.nctId) order.push('clinicaltrials')
    if (identifiers.setId) order.push('dailymed', 'openfda')
    if (targetUrl) order.push('firecrawl')

    const dedupedOrder = [...new Set(order)]
    const nowIso = this.#now().toISOString()
    let bestItem = existing
    let rawContent: string | undefined
    let rawContentType: string | undefined
    let fromCache = false

    for (const providerId of dedupedOrder) {
      const provider = this.#providers.get(providerId)
      if (!provider?.fetch) continue
      const ctx = this.#resolveCallContext(request.workspaceId, providerId, signal)
      const cacheKey = TwoTierResultCache.buildKey(`fetch:${providerId}`, 'v1', {
        identifiers,
        url: targetUrl,
      })
      const computed = await this.#cache.getOrCompute(
        cacheKey,
        CACHE_TTL_MS.fetch,
        () => provider.fetch!({ identifiers, url: targetUrl, title: request.title ?? bestItem?.title }, ctx),
        outcome => outcome.status === 'ok',
      )
      if (computed.value.status !== 'ok') continue
      if (computed.cacheHit !== 'miss') fromCache = true

      const outcome = computed.value
      if (outcome.candidate) {
        bestItem = mergeCandidateIntoItem(
          request.workspaceId,
          {
            ...outcome.candidate,
            ...(outcome.fullTextSections ? { fullTextSections: outcome.fullTextSections } : {}),
            ...(outcome.rights ? { rights: outcome.rights } : {}),
          },
          bestItem,
          nowIso,
          'cached',
        )
      } else if (bestItem && outcome.fullTextSections && outcome.fullTextSections.length > 0) {
        bestItem = {
          ...bestItem,
          fullTextSections: [...outcome.fullTextSections],
          retention: retentionRank(bestItem.retention) > retentionRank('cached') ? bestItem.retention : 'cached',
          ...(outcome.rights ? { rights: outcome.rights } : {}),
          updatedAt: nowIso,
        }
      }

      if (outcome.rawContent) {
        rawContent = outcome.rawContent
        rawContentType = outcome.rawContentType
      }
      if (bestItem && bestItem.fullTextSections.length > 0) break
    }

    if (!bestItem) {
      throw new Error(`Unable to fetch retrieval item for identifiers=${JSON.stringify(identifiers)}`)
    }

    const persisted = this.#itemStore.upsert(bestItem)
    return {
      item: persisted,
      ...(rawContent ? { rawContent } : {}),
      ...(rawContentType ? { rawContentType } : {}),
      fromCache,
    }
  }

  /**
   * Explicitly retains an item into the workspace's permanent local library (`retained` tier),
   * gated by `ContentRights` + `PolicyEnforcementMode` (`advisory` vs `strict`), persisting raw
   * binaries to `BlobStore` and indexing full text into SQLite FTS5.
   */
  async retain(request: RetrievalRetainRequest, signal?: AbortSignal): Promise<RetrievalRetainResult> {
    let item = request.item ?? this.#itemStore.findByCanonicalOrId(request.workspaceId, {
      id: request.itemId,
      identifiers: request.identifiers,
    })

    let rawContent = request.rawContent
    if (!item || (item.fullTextSections.length === 0 && (item.identifiers.doi || item.identifiers.pmcid || item.identifiers.pmid || request.url))) {
      try {
        const fetched = await this.fetch({
          workspaceId: request.workspaceId,
          itemId: item?.id ?? request.itemId,
          identifiers: item?.identifiers ?? request.identifiers,
          url: request.url ?? item?.url,
          title: item?.title,
        }, signal)
        item = fetched.item
        rawContent = rawContent ?? fetched.rawContent
      } catch {
        // Proceed with existing metadata if remote full-text fetch fails
      }
    }

    if (!item) {
      throw new Error(`Retrieval item not found for retain: ${request.itemId ?? JSON.stringify(request.identifiers)}`)
    }

    const enforcementMode = request.enforcementMode ?? this.#getEnforcementMode?.(request.workspaceId) ?? 'advisory'
    const rightsDecision = evaluateContentRights(item.rights, 'full-text-retain', enforcementMode)
    if (!rightsDecision.allowed) {
      return {
        retained: false,
        item,
        rightsDecision,
      }
    }

    let blobSha256 = item.blobSha256
    if (this.#blobStore && rawContent && rawContent.length > 0) {
      const stored = await this.#blobStore.put(rawContent)
      blobSha256 = stored.sha256
    }

    const nowIso = this.#now().toISOString()
    const retainedItem: RetrievalItem = {
      ...item,
      retention: 'retained',
      indexedInFts5: true,
      ...(blobSha256 ? { blobSha256 } : {}),
      updatedAt: nowIso,
    }
    const persisted = this.#itemStore.upsert(retainedItem)
    this.#index.upsert(itemToIndexDocument(persisted))

    return {
      retained: true,
      item: persisted,
      rightsDecision,
    }
  }

  /**
   * Reads a single item or a targeted section by locator (never dumping entire raw corpora into LLM context).
   */
  get(workspaceId: string, itemId: string, locator?: string): RetrievalGetSectionResult | undefined {
    const item = this.#itemStore.findByCanonicalOrId(workspaceId, { id: itemId })
    if (!item) return undefined
    if (locator) {
      const match = item.fullTextSections.find(s => s.locator === locator || s.heading === locator)
      if (match) {
        return { item, locator: match.locator, heading: match.heading, text: match.text }
      }
    }
    if (item.fullTextSections.length > 0) {
      const first = item.fullTextSections[0]!
      return { item, locator: first.locator, heading: first.heading, text: first.text }
    }
    return {
      item,
      locator: item.canonicalKey,
      heading: item.title,
      text: item.abstract || item.title,
    }
  }

  /**
   * Synchronizes a single shared Retrieval Source (`journal`, `rss`, `topic-query`, `clinical-feed`).
   * Guarantees zero watermark advancement on provider error, deduplicating by canonical key and
   * propagating retraction / preprint-to-published updates onto existing items.
   */
  async syncSource(request: SyncSourceRequest, signal?: AbortSignal): Promise<SyncSourceResult> {
    const provider = this.#providers.get(request.providerId)
    if (!provider?.sync) {
      return {
        outcome: {
          status: 'error',
          candidates: [],
          nextCursor: request.cursor,
          nextEtag: request.etag,
          nextLastModified: request.lastModified,
          watermark: request.sinceWatermark,
          hasMore: false,
          message: `Provider "${request.providerId}" does not support sync.`,
        },
        items: [],
        newItemIds: [],
        updatedItemIds: [],
      }
    }

    const ctx = this.#resolveCallContext(request.workspaceId, request.providerId, signal)
    const outcome = await provider.sync(
      {
        stableKey: request.stableKey,
        config: request.config,
        cursor: request.cursor,
        etag: request.etag,
        lastModified: request.lastModified,
        sinceWatermark: request.sinceWatermark,
        limit: request.limit ?? 25,
      },
      ctx,
    )

    if (outcome.status !== 'ok') {
      return { outcome, items: [], newItemIds: [], updatedItemIds: [] }
    }

    const nowIso = this.#now().toISOString()
    const items: RetrievalItem[] = []
    const newItemIds: string[] = []
    const updatedItemIds: string[] = []

    for (const candidate of outcome.candidates) {
      const canonicalKey = computeCanonicalKey({
        identifiers: candidate.identifiers,
        title: candidate.title,
        kind: candidate.kind,
      })
      const existing = this.#itemStore.findByCanonicalOrId(request.workspaceId, {
        canonicalKey,
        identifiers: candidate.identifiers,
      })
      const merged = mergeCandidateIntoItem(
        request.workspaceId,
        candidate,
        existing,
        nowIso,
        'reference-only',
        request.stableKey,
      )
      const persisted = this.#itemStore.upsert(merged)
      items.push(persisted)

      if (!existing) {
        newItemIds.push(persisted.id)
      } else if (
        existing.retractionStatus !== persisted.retractionStatus
        || existing.publishedVersionDoi !== persisted.publishedVersionDoi
        || existing.abstract.length < persisted.abstract.length
      ) {
        updatedItemIds.push(persisted.id)
        if (persisted.indexedInFts5) {
          this.#index.upsert(itemToIndexDocument(persisted))
        }
      }
    }

    return { outcome, items, newItemIds, updatedItemIds }
  }

  async discoverSources(
    workspaceId: string,
    query: string,
    signal?: AbortSignal,
  ): Promise<readonly DiscoveredSourceCandidate[]> {
    const smart = detectSmartSearchInput(query)
    if (smart.kind === 'rss-url' || smart.kind === 'url') {
      return [{
        kind: 'rss',
        providerId: 'rss',
        name: new URL(smart.value).hostname,
        stableKey: smart.value,
        feedUrl: smart.value,
        description: '直接订阅此 RSS / Atom 更新源',
      }]
    }

    const results: DiscoveredSourceCandidate[] = []
    const discoverProviders: RetrievalProviderId[] = ['crossref', 'mesh']
    await Promise.all(
      discoverProviders.map(async (providerId) => {
        const provider = this.#providers.get(providerId)
        if (!provider?.discover) return
        const ctx = this.#resolveCallContext(workspaceId, providerId, signal)
        const found = await provider.discover(query, ctx).catch(() => [])
        results.push(...found)
      }),
    )
    return results
  }

  async fetchRelated(
    workspaceId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<readonly RetrievalItem[]> {
    const item = this.#itemStore.findByCanonicalOrId(workspaceId, { id: itemId })
    if (!item) return []
    const openalex = this.#providers.get('openalex')
    if (!openalex?.fetchRelated) return []

    const ctx = this.#resolveCallContext(workspaceId, 'openalex', signal)
    const cacheKey = TwoTierResultCache.buildKey('related:openalex', 'v1', item.identifiers)
    const computed = await this.#cache.getOrCompute(
      cacheKey,
      CACHE_TTL_MS.related,
      () => openalex.fetchRelated!(item.identifiers, ctx),
      list => list.length > 0,
    )

    const nowIso = this.#now().toISOString()
    return computed.value.map((candidate) => {
      const canonicalKey = computeCanonicalKey({
        identifiers: candidate.identifiers,
        title: candidate.title,
        kind: candidate.kind,
      })
      const existing = this.#itemStore.findByCanonicalOrId(workspaceId, {
        canonicalKey,
        identifiers: candidate.identifiers,
      })
      return this.#itemStore.upsert(
        mergeCandidateIntoItem(workspaceId, candidate, existing, nowIso, 'reference-only'),
      )
    })
  }

  /**
   * Rebuilds the derived SQLite FTS5 index from retained Operational items.
   */
  rebuildIndex(workspaceId: string): { readonly indexedCount: number; readonly engineName: string } {
    this.#index.clear(workspaceId)
    const retained = this.#itemStore.list(workspaceId, { retention: 'retained', limit: 10_000 })
    const docs = retained.map(itemToIndexDocument)
    this.#index.upsertBatch(docs)
    return {
      indexedCount: docs.length,
      engineName: this.#index.engineName,
    }
  }
}
