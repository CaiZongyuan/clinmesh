import type {
  ContentRightsEvaluationResult,
  RetrievalIdentifiers,
  RetrievalItem,
  RetrievalProviderId,
  RetrievalRetentionTier,
  RetrievalSearchRequest,
  RetrievalSearchResponse,
  RetrievalSourceKind,
  RetrievalSourceRecord,
  SearchSourceProviderSetting,
  UpdateSearchSourceProviderRequest,
} from '@clinmesh/contracts/retrieval'
import type {
  CitationFormat,
  DiscoveredSourceCandidate,
  RetrievalGetSectionResult,
  SyncSourceResult,
} from '@clinmesh/retrieval'
import { createPortToken } from '../../kernel/index.ts'

export class RetrievalError extends Error {
  readonly code: string
  readonly status: 400 | 401 | 403 | 404 | 409 | 500

  constructor(code: string, message: string, status: 400 | 401 | 403 | 404 | 409 | 500 = 400) {
    super(message)
    this.name = 'RetrievalError'
    this.code = code
    this.status = status
  }
}

export interface RetrievalActorContext {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
}

export interface UpsertRetrievalSourceInput {
  readonly kind: RetrievalSourceKind
  readonly providerId: RetrievalProviderId
  readonly name: string
  readonly stableKey: string
  readonly config?: Record<string, unknown> | undefined
}

export interface RetrievalProviderProbeResult {
  readonly providerId: RetrievalProviderId
  readonly ok: boolean
  readonly latencyMs: number
  readonly message: string
}

export interface RetrievalPort {
  search(actor: RetrievalActorContext, request: RetrievalSearchRequest, signal?: AbortSignal): Promise<RetrievalSearchResponse>
  fetchItem(
    actor: RetrievalActorContext,
    input: {
      readonly itemId?: string | undefined
      readonly identifiers?: RetrievalIdentifiers | undefined
      readonly url?: string | undefined
      readonly providerId?: RetrievalProviderId | undefined
      readonly title?: string | undefined
    },
    signal?: AbortSignal,
  ): Promise<{ readonly item: RetrievalItem; readonly fromCache: boolean }>
  retainItem(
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
  }>
  getItemSection(actor: RetrievalActorContext, itemId: string, locator?: string): RetrievalGetSectionResult | undefined
  getItem(workspaceId: string, itemId: string): RetrievalItem | undefined
  listItems(
    workspaceId: string,
    options?: { readonly limit?: number | undefined; readonly retention?: RetrievalRetentionTier | undefined },
  ): readonly RetrievalItem[]
  upsertLocalItem(item: RetrievalItem, options?: { readonly indexInFts?: boolean | undefined }): RetrievalItem
  fetchRelated(actor: RetrievalActorContext, itemId: string, signal?: AbortSignal): Promise<readonly RetrievalItem[]>
  formatCitation(actor: RetrievalActorContext, itemId: string, format: CitationFormat): string
  listProviderSettings(workspaceId: string): readonly SearchSourceProviderSetting[]
  updateProviderSetting(
    actor: RetrievalActorContext,
    input: UpdateSearchSourceProviderRequest,
  ): SearchSourceProviderSetting
  probeProvider(
    actor: RetrievalActorContext,
    providerId: RetrievalProviderId,
    signal?: AbortSignal,
  ): Promise<RetrievalProviderProbeResult>
  listSources(workspaceId: string): readonly RetrievalSourceRecord[]
  getOrCreateSource(workspaceId: string, input: UpsertRetrievalSourceInput): RetrievalSourceRecord
  getSource(workspaceId: string, sourceId: string): RetrievalSourceRecord | undefined
  discoverSources(actor: RetrievalActorContext, query: string, signal?: AbortSignal): Promise<readonly DiscoveredSourceCandidate[]>
  syncSourceById(
    workspaceId: string,
    sourceId: string,
    options?: { readonly limit?: number | undefined; readonly signal?: AbortSignal | undefined },
  ): Promise<{ readonly source: RetrievalSourceRecord; readonly sync: SyncSourceResult }>
  rebuildIndex(workspaceId: string): { readonly indexedCount: number; readonly engineName: string }
  getIndexDiagnostics(workspaceId: string): {
    readonly engineName: string
    readonly indexedDocumentCount: number
    readonly cacheStats: { readonly l1Hits: number; readonly l2Hits: number; readonly misses: number; readonly l1Size: number }
  }
  close(): void
}

export const RETRIEVAL_PORT = createPortToken<RetrievalPort>('retrieval.service', {
  owner: 'retrieval',
  description: 'Unified medical retrieval engine, FTS5 derived index, ContentRights gate & shared Radar sources',
})
