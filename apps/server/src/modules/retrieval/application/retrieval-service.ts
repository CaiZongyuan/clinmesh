import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { PolicyEnforcementMode } from '@clinmesh/contracts/data-policy'
import type {
  ContentRightsEvaluationResult,
  RetrievalIdentifiers,
  RetrievalItem,
  RetrievalProviderId,
  RetrievalRetentionTier,
  RetrievalSearchRequest,
  RetrievalSearchResponse,
  RetrievalSourceRecord,
  SearchSourceProviderSetting,
  UpdateSearchSourceProviderRequest,
} from '@clinmesh/contracts/retrieval'
import {
  DEFAULT_SEARCH_SOURCE_CATALOG,
  formatItemCitation,
  RetrievalEngine,
  SqliteFtsSearchIndex,
  type CitationFormat,
  type DiscoveredSourceCandidate,
  type FetchLike,
  type GuidelineCorpusAdapter,
  type ProviderRuntimeConfig,
  type RetrievalGetSectionResult,
  type SyncSourceResult,
} from '@clinmesh/retrieval'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import { RetrievalRepository } from '../infra/retrieval-repository.ts'
import { createRetrievalSecretsStore, type RetrievalSecretsStore } from '../infra/retrieval-secrets-store.ts'
import {
  RetrievalError,
  type RetrievalActorContext,
  type RetrievalPort,
  type RetrievalProviderProbeResult,
  type UpsertRetrievalSourceInput,
} from '../ports.ts'

export interface RetrievalServiceOptions {
  readonly database: ClinMeshDatabase
  readonly dataGovernance: DataGovernancePort
  readonly indexDatabasePath?: string | undefined
  readonly guidelineCorpus?: GuidelineCorpusAdapter | undefined
  readonly fetchImpl?: FetchLike | undefined
  readonly now?: (() => Date) | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

export class RetrievalService implements RetrievalPort {
  readonly #repo: RetrievalRepository
  readonly #index: SqliteFtsSearchIndex
  readonly #engine: RetrievalEngine
  readonly #secrets: RetrievalSecretsStore
  readonly #dataGovernance: DataGovernancePort
  readonly #now: () => Date

  constructor(options: RetrievalServiceOptions) {
    this.#now = options.now ?? (() => new Date())
    this.#dataGovernance = options.dataGovernance
    this.#repo = new RetrievalRepository(options.database)
    this.#secrets = createRetrievalSecretsStore({
      runtimeDataDir: options.dataGovernance.runtimeDataDir,
      env: options.env,
    })

    const indexPath = options.indexDatabasePath
      ?? (options.database.driver.name === ':memory:'
        ? ':memory:'
        : join(options.dataGovernance.runtimeDataDir, 'clinmesh-retrieval.sqlite'))

    this.#index = new SqliteFtsSearchIndex({ dbPath: indexPath })
    this.#engine = new RetrievalEngine({
      index: this.#index,
      itemStore: this.#repo,
      cacheBackend: this.#index.asCacheBackend(),
      blobStore: {
        put: async (content) => {
          const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
          const sha256 = createHash('sha256').update(buf).digest('hex')
          const key = `retrieval/sha256/${sha256.slice(0, 2)}/${sha256}`
          const res = await options.dataGovernance.blobStore.put(key, buf, {
            contentType: 'text/plain; charset=utf-8',
            expectedSha256: sha256,
          })
          return { sha256: res.sha256, byteLength: res.byteLength }
        },
      },
      guidelineCorpus: options.guidelineCorpus,
      fetchImpl: options.fetchImpl,
      now: this.#now,
      getProviderSettings: workspaceId => this.listProviderSettings(workspaceId),
      getProviderConfigs: workspaceId => this.#buildRuntimeConfigs(workspaceId),
      getEnforcementMode: workspaceId => this.#resolveEnforcementMode(workspaceId),
    })
  }

  #resolveEnforcementMode(workspaceId: string): PolicyEnforcementMode {
    try {
      return this.#dataGovernance.getWorkspacePolicy(workspaceId).enforcementMode
    } catch {
      return 'advisory'
    }
  }

  #buildRuntimeConfigs(workspaceId: string): ReadonlyMap<RetrievalProviderId, ProviderRuntimeConfig> {
    const settings = this.listProviderSettings(workspaceId)
    const map = new Map<RetrievalProviderId, ProviderRuntimeConfig>()
    for (const s of settings) {
      map.set(s.providerId, {
        enabled: s.enabled,
        ...(s.mailto ? { mailto: s.mailto } : {}),
        ...(s.baseUrl ? { baseUrl: s.baseUrl } : {}),
        ...(s.allowedDomains.length > 0 ? { allowedDomains: s.allowedDomains } : {}),
        ...(this.#secrets.getApiKey(s.providerId) ? { apiKey: this.#secrets.getApiKey(s.providerId) } : {}),
      })
    }
    return map
  }

  async search(
    actor: RetrievalActorContext,
    request: RetrievalSearchRequest,
    signal?: AbortSignal,
  ): Promise<RetrievalSearchResponse> {
    return this.#engine.search(actor.workspaceId, request, signal)
  }

  async fetchItem(
    actor: RetrievalActorContext,
    input: {
      readonly itemId?: string | undefined
      readonly identifiers?: RetrievalIdentifiers | undefined
      readonly url?: string | undefined
      readonly providerId?: RetrievalProviderId | undefined
      readonly title?: string | undefined
    },
    signal?: AbortSignal,
  ): Promise<{ readonly item: RetrievalItem; readonly fromCache: boolean }> {
    try {
      const res = await this.#engine.fetch({
        workspaceId: actor.workspaceId,
        ...input,
      }, signal)
      return { item: res.item, fromCache: res.fromCache }
    } catch (error) {
      throw new RetrievalError(
        'RETRIEVAL_FETCH_FAILED',
        error instanceof Error ? error.message : '无法拉取文献内容。',
        404,
      )
    }
  }

  async retainItem(
    actor: RetrievalActorContext,
    input: {
      readonly itemId?: string | undefined
      readonly identifiers?: RetrievalIdentifiers | undefined
      readonly url?: string | undefined
      readonly rawContent?: string | undefined
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly retained: boolean
    readonly item: RetrievalItem
    readonly rightsDecision: ContentRightsEvaluationResult
  }> {
    try {
      return await this.#engine.retain({
        workspaceId: actor.workspaceId,
        ...input,
      }, signal)
    } catch (error) {
      throw new RetrievalError(
        'RETRIEVAL_RETAIN_FAILED',
        error instanceof Error ? error.message : '无法留存文献到本地文献库。',
        404,
      )
    }
  }

  getItemSection(actor: RetrievalActorContext, itemId: string, locator?: string): RetrievalGetSectionResult | undefined {
    return this.#engine.get(actor.workspaceId, itemId, locator)
  }

  getItem(workspaceId: string, itemId: string): RetrievalItem | undefined {
    return this.#repo.findByCanonicalOrId(workspaceId, { id: itemId })
  }

  listItems(
    workspaceId: string,
    options?: { readonly limit?: number | undefined; readonly retention?: RetrievalRetentionTier | undefined },
  ): readonly RetrievalItem[] {
    return this.#repo.list(workspaceId, options)
  }

  upsertLocalItem(item: RetrievalItem, options: { readonly indexInFts?: boolean | undefined } = {}): RetrievalItem {
    const saved = this.#repo.upsert(item)
    if (options.indexInFts || saved.retention === 'retained') {
      const bodyText = saved.fullTextSections.map(s => `${s.heading}\n${s.text}`).join('\n\n')
      this.#index.upsert({
        itemId: saved.id,
        workspaceId: saved.workspaceId,
        kind: saved.kind,
        providerId: saved.providerId,
        title: saved.title,
        abstract: saved.abstract,
        bodyText,
        journal: saved.journal,
        authorsText: saved.authors.join(' '),
        identifiersText: Object.values(saved.identifiers).filter(Boolean).join(' '),
        jurisdiction: saved.jurisdiction,
        retention: saved.retention,
        retractionStatus: saved.retractionStatus,
        publishedAt: saved.publishedAt,
        updatedAt: saved.updatedAt,
      })
    }
    return saved
  }

  async fetchRelated(actor: RetrievalActorContext, itemId: string, signal?: AbortSignal): Promise<readonly RetrievalItem[]> {
    return this.#engine.fetchRelated(actor.workspaceId, itemId, signal)
  }

  formatCitation(actor: RetrievalActorContext, itemId: string, format: CitationFormat): string {
    const item = this.#repo.findByCanonicalOrId(actor.workspaceId, { id: itemId })
    if (!item) {
      throw new RetrievalError('ITEM_NOT_FOUND', '未找到指定文献记录。', 404)
    }
    return formatItemCitation(item, format)
  }

  listProviderSettings(workspaceId: string): readonly SearchSourceProviderSetting[] {
    const overrides = this.#repo.listProviderOverrides(workspaceId)
    return DEFAULT_SEARCH_SOURCE_CATALOG.map((base) => {
      const ov = overrides.get(base.providerId)
      const hasApiKey = this.#secrets.hasApiKey(base.providerId)
      if (!ov) {
        return { ...base, hasApiKey }
      }
      return {
        ...base,
        enabled: ov.enabled,
        scenarios: {
          clinical: ov.scenarioClinical,
          research: ov.scenarioResearch,
          subscribe: ov.scenarioSubscribe,
        },
        priority: ov.priority,
        ...(ov.mailto ? { mailto: ov.mailto } : (base.mailto ? { mailto: base.mailto } : {})),
        ...(ov.baseUrl ? { baseUrl: ov.baseUrl } : (base.baseUrl ? { baseUrl: base.baseUrl } : {})),
        allowedDomains: [...ov.allowedDomains],
        hasApiKey,
      }
    })
  }

  updateProviderSetting(
    actor: RetrievalActorContext,
    input: UpdateSearchSourceProviderRequest,
  ): SearchSourceProviderSetting {
    const current = this.listProviderSettings(actor.workspaceId).find(s => s.providerId === input.providerId)
    if (!current) {
      throw new RetrievalError('PROVIDER_NOT_FOUND', `未知检索源：${input.providerId}`, 404)
    }

    if (input.apiKey !== undefined) {
      this.#secrets.setApiKey(input.providerId, input.apiKey)
    }

    const nextEnabled = input.enabled ?? current.enabled
    const nextClinical = input.scenarios?.clinical ?? current.scenarios.clinical
    const nextResearch = input.scenarios?.research ?? current.scenarios.research
    const nextSubscribe = input.scenarios?.subscribe ?? current.scenarios.subscribe
    const nextPriority = input.priority ?? current.priority
    const nextMailto = input.mailto === null ? undefined : (input.mailto ?? current.mailto)
    const nextBaseUrl = input.baseUrl === null ? undefined : (input.baseUrl ?? current.baseUrl)
    const nextAllowedDomains = input.allowedDomains ?? current.allowedDomains

    this.#repo.upsertProviderOverride({
      workspaceId: actor.workspaceId,
      providerId: input.providerId,
      enabled: nextEnabled,
      scenarioClinical: nextClinical,
      scenarioResearch: nextResearch,
      scenarioSubscribe: nextSubscribe,
      priority: nextPriority,
      ...(nextMailto ? { mailto: nextMailto } : {}),
      ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
      allowedDomains: nextAllowedDomains,
      updatedAt: this.#now().toISOString(),
    })

    return this.listProviderSettings(actor.workspaceId).find(s => s.providerId === input.providerId)!
  }

  async probeProvider(
    actor: RetrievalActorContext,
    providerId: RetrievalProviderId,
    signal?: AbortSignal,
  ): Promise<RetrievalProviderProbeResult> {
    const started = this.#now().getTime()
    if (providerId === 'local-library' || providerId === 'local-guidelines') {
      return {
        providerId,
        ok: true,
        latencyMs: Math.max(0, this.#now().getTime() - started),
        message: `本地索引就绪（已索引 ${this.#index.count(actor.workspaceId)} 条全文记录）。`,
      }
    }
    const res = await this.#engine.search(actor.workspaceId, {
      query: 'stroke',
      mode: 'balanced',
      scenario: 'research',
      providers: [providerId],
      limit: 1,
      includeMeshExpansion: false,
    }, signal)
    const status = res.providerStatuses.find(p => p.providerId === providerId)
    const ok = status?.status === 'ok' || status?.status === 'cached'
    return {
      providerId,
      ok,
      latencyMs: status?.latencyMs ?? Math.max(0, this.#now().getTime() - started),
      message: ok
        ? `连接正常（返回 ${status?.count ?? 0} 条样例结果）。`
        : (status?.message ?? '连接测试未返回结果，请检查网络或配置。'),
    }
  }

  listSources(workspaceId: string): readonly RetrievalSourceRecord[] {
    return this.#repo.listSources(workspaceId)
  }

  getOrCreateSource(workspaceId: string, input: UpsertRetrievalSourceInput): RetrievalSourceRecord {
    return this.#repo.getOrCreateSource(workspaceId, input, this.#now().toISOString())
  }

  getSource(workspaceId: string, sourceId: string): RetrievalSourceRecord | undefined {
    return this.#repo.getSource(workspaceId, sourceId)
  }

  async discoverSources(
    actor: RetrievalActorContext,
    query: string,
    signal?: AbortSignal,
  ): Promise<readonly DiscoveredSourceCandidate[]> {
    return this.#engine.discoverSources(actor.workspaceId, query, signal)
  }

  async syncSourceById(
    workspaceId: string,
    sourceId: string,
    options: { readonly limit?: number | undefined; readonly signal?: AbortSignal | undefined } = {},
  ): Promise<{ readonly source: RetrievalSourceRecord; readonly sync: SyncSourceResult }> {
    const source = this.#repo.getSource(workspaceId, sourceId)
    if (!source) {
      throw new RetrievalError('SOURCE_NOT_FOUND', `未找到订阅源：${sourceId}`, 404)
    }

    const sync = await this.#engine.syncSource({
      workspaceId,
      providerId: source.providerId,
      stableKey: source.stableKey,
      config: source.config,
      cursor: source.syncCursor,
      etag: source.etag,
      lastModified: source.lastModified,
      sinceWatermark: source.lastSuccessWatermark,
      limit: options.limit ?? 25,
    }, options.signal)

    const updated = this.#repo.recordSourceSyncResult(workspaceId, sourceId, {
      status: sync.outcome.status === 'error' ? 'error' : 'ok',
      syncCursor: sync.outcome.nextCursor,
      etag: sync.outcome.nextEtag,
      lastModified: sync.outcome.nextLastModified,
      watermark: sync.outcome.watermark,
      newItemsCount: sync.newItemIds.length,
      errorMessage: sync.outcome.message ?? null,
      attemptedAt: this.#now().toISOString(),
    })

    return { source: updated, sync }
  }

  rebuildIndex(workspaceId: string): { readonly indexedCount: number; readonly engineName: string } {
    return this.#engine.rebuildIndex(workspaceId)
  }

  getIndexDiagnostics(workspaceId: string) {
    return {
      engineName: this.#engine.indexEngineName,
      indexedDocumentCount: this.#index.count(workspaceId),
      cacheStats: this.#engine.cacheStats,
    }
  }

  close(): void {
    this.#index.close()
  }
}
