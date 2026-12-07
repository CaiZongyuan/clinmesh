import { randomUUID } from 'node:crypto'
import {
  contentRightsSchema,
  retrievalIdentifiersSchema,
  retrievalKeyMetricSchema,
  retrievalSectionSchema,
  type RetrievalIdentifiers,
  type RetrievalItem,
  type RetrievalItemKind,
  type RetrievalProviderId,
  type RetrievalRetentionTier,
  type RetrievalSourceKind,
  type RetrievalSourceRecord,
} from '@clinmesh/contracts/retrieval'
import {
  computeCanonicalKey,
  normalizeIdentifiers,
  type ItemStorePort,
} from '@clinmesh/retrieval'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { UpsertRetrievalSourceInput } from '../ports.ts'

export interface StoredProviderSettingRow {
  readonly workspaceId: string
  readonly providerId: RetrievalProviderId
  readonly enabled: boolean
  readonly scenarioClinical: boolean
  readonly scenarioResearch: boolean
  readonly scenarioSubscribe: boolean
  readonly priority: number
  readonly mailto?: string | undefined
  readonly baseUrl?: string | undefined
  readonly allowedDomains: readonly string[]
  readonly updatedAt: string
}

interface RawItemRow {
  workspace_id: string
  item_id: string
  canonical_key: string
  kind: RetrievalItemKind
  provider_id: RetrievalProviderId
  source_id: string | null
  title: string
  english_title: string | null
  abstract: string
  takeaway: string | null
  key_metrics_json: string
  authors_json: string
  journal: string | null
  published_at: string | null
  url: string | null
  identifiers_json: string
  jurisdiction: string
  retention: RetrievalRetentionTier
  indexed_in_fts5: number
  blob_sha256: string | null
  full_text_sections_json: string
  retraction_status: 'active' | 'corrected' | 'retracted'
  is_preprint: number
  published_version_doi: string | null
  citation_count: number | null
  rights_json: string
  metadata_json: string
  created_at: string
  updated_at: string
}

interface RawSourceRow {
  source_id: string
  workspace_id: string
  kind: RetrievalSourceKind
  provider_id: RetrievalProviderId
  name: string
  stable_key: string
  config_json: string
  sync_cursor: string | null
  etag: string | null
  last_modified: string | null
  last_success_watermark: string | null
  last_attempt_at: string | null
  last_status: 'idle' | 'ok' | 'error'
  last_error: string | null
  consecutive_failures: number
  total_items_synced: number
  created_at: string
  updated_at: string
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function mapItemRow(row: RawItemRow): RetrievalItem {
  const identifiers = retrievalIdentifiersSchema.catch({}).parse(safeJsonParse(row.identifiers_json, {}))
  const keyMetrics = z.array(retrievalKeyMetricSchema).catch([]).parse(safeJsonParse(row.key_metrics_json, []))
  const authors = z.array(z.string()).catch([]).parse(safeJsonParse(row.authors_json, []))
  const fullTextSections = z.array(retrievalSectionSchema).catch([]).parse(safeJsonParse(row.full_text_sections_json, []))
  const rights = contentRightsSchema.parse(safeJsonParse(row.rights_json, {}))
  const metadata = safeJsonParse<Record<string, unknown>>(row.metadata_json, {})

  return {
    id: row.item_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    title: row.title,
    ...(row.english_title ? { englishTitle: row.english_title } : {}),
    abstract: row.abstract,
    ...(row.takeaway ? { takeaway: row.takeaway } : {}),
    keyMetrics,
    authors,
    ...(row.journal ? { journal: row.journal } : {}),
    ...(row.published_at ? { publishedAt: row.published_at } : {}),
    ...(row.url ? { url: row.url } : {}),
    identifiers,
    canonicalKey: row.canonical_key,
    providerId: row.provider_id,
    ...(row.source_id ? { sourceId: row.source_id } : {}),
    jurisdiction: row.jurisdiction,
    retention: row.retention,
    indexedInFts5: row.indexed_in_fts5 === 1,
    ...(row.blob_sha256 ? { blobSha256: row.blob_sha256 } : {}),
    fullTextSections,
    retractionStatus: row.retraction_status,
    isPreprint: row.is_preprint === 1,
    ...(row.published_version_doi ? { publishedVersionDoi: row.published_version_doi } : {}),
    ...(row.citation_count !== null ? { citationCount: row.citation_count } : {}),
    rights,
    metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapSourceRow(row: RawSourceRow): RetrievalSourceRecord {
  return {
    id: row.source_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    providerId: row.provider_id,
    name: row.name,
    stableKey: row.stable_key,
    config: safeJsonParse<Record<string, unknown>>(row.config_json, {}),
    syncCursor: row.sync_cursor,
    etag: row.etag,
    lastModified: row.last_modified,
    lastSuccessWatermark: row.last_success_watermark,
    lastAttemptAt: row.last_attempt_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    consecutiveFailures: row.consecutive_failures,
    totalItemsSynced: row.total_items_synced,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class RetrievalRepository implements ItemStorePort {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  /* ========================= Provider Settings ========================= */
  listProviderOverrides(workspaceId: string): Map<RetrievalProviderId, StoredProviderSettingRow> {
    const rows = this.#database.driver
      .prepare('SELECT * FROM retrieval_provider_setting WHERE workspace_id = ?')
      .all(workspaceId) as {
        workspace_id: string
        provider_id: RetrievalProviderId
        enabled: number
        scenario_clinical: number
        scenario_research: number
        scenario_subscribe: number
        priority: number
        mailto: string | null
        base_url: string | null
        allowed_domains_json: string
        updated_at: string
      }[]

    const map = new Map<RetrievalProviderId, StoredProviderSettingRow>()
    for (const row of rows) {
      map.set(row.provider_id, {
        workspaceId: row.workspace_id,
        providerId: row.provider_id,
        enabled: row.enabled === 1,
        scenarioClinical: row.scenario_clinical === 1,
        scenarioResearch: row.scenario_research === 1,
        scenarioSubscribe: row.scenario_subscribe === 1,
        priority: row.priority,
        ...(row.mailto ? { mailto: row.mailto } : {}),
        ...(row.base_url ? { baseUrl: row.base_url } : {}),
        allowedDomains: z.array(z.string()).catch([]).parse(safeJsonParse(row.allowed_domains_json, [])),
        updatedAt: row.updated_at,
      })
    }
    return map
  }

  upsertProviderOverride(row: StoredProviderSettingRow): void {
    this.#database.driver.prepare(`
      INSERT INTO retrieval_provider_setting (
        workspace_id, provider_id, enabled, scenario_clinical, scenario_research, scenario_subscribe,
        priority, mailto, base_url, allowed_domains_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, provider_id) DO UPDATE SET
        enabled = excluded.enabled,
        scenario_clinical = excluded.scenario_clinical,
        scenario_research = excluded.scenario_research,
        scenario_subscribe = excluded.scenario_subscribe,
        priority = excluded.priority,
        mailto = excluded.mailto,
        base_url = excluded.base_url,
        allowed_domains_json = excluded.allowed_domains_json,
        updated_at = excluded.updated_at
    `).run(
      row.workspaceId,
      row.providerId,
      row.enabled ? 1 : 0,
      row.scenarioClinical ? 1 : 0,
      row.scenarioResearch ? 1 : 0,
      row.scenarioSubscribe ? 1 : 0,
      row.priority,
      row.mailto ?? null,
      row.baseUrl ?? null,
      JSON.stringify(row.allowedDomains),
      row.updatedAt,
    )
  }

  /* ========================= Retrieval Items (ItemStorePort) ========================= */
  findByCanonicalOrId(
    workspaceId: string,
    lookup: {
      readonly id?: string | undefined
      readonly canonicalKey?: string | undefined
      readonly identifiers?: RetrievalIdentifiers | undefined
    },
  ): RetrievalItem | undefined {
    if (lookup.id) {
      const byId = this.#database.driver
        .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? AND item_id = ?')
        .get(workspaceId, lookup.id) as RawItemRow | undefined
      if (byId) return mapItemRow(byId)
    }

    const normIds = lookup.identifiers ? normalizeIdentifiers(lookup.identifiers) : undefined
    const canonicalKey = lookup.canonicalKey
      ?? (normIds && Object.keys(normIds).length > 0 ? computeCanonicalKey({ identifiers: normIds, title: '' }) : undefined)

    if (canonicalKey) {
      const byKey = this.#database.driver
        .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? AND canonical_key = ?')
        .get(workspaceId, canonicalKey) as RawItemRow | undefined
      if (byKey) return mapItemRow(byKey)
    }

    if (normIds?.doi) {
      const byDoi = this.#database.driver
        .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? AND doi = ? LIMIT 1')
        .get(workspaceId, normIds.doi) as RawItemRow | undefined
      if (byDoi) return mapItemRow(byDoi)
    }

    if (normIds?.pmid) {
      const byPmid = this.#database.driver
        .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? AND pmid = ? LIMIT 1')
        .get(workspaceId, normIds.pmid) as RawItemRow | undefined
      if (byPmid) return mapItemRow(byPmid)
    }

    if (normIds?.pmcid) {
      const byPmcid = this.#database.driver
        .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? AND pmcid = ? LIMIT 1')
        .get(workspaceId, normIds.pmcid) as RawItemRow | undefined
      if (byPmcid) return mapItemRow(byPmcid)
    }

    if (normIds?.nctId) {
      const byNct = this.#database.driver
        .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? AND nct_id = ? LIMIT 1')
        .get(workspaceId, normIds.nctId) as RawItemRow | undefined
      if (byNct) return mapItemRow(byNct)
    }

    return undefined
  }

  upsert(item: RetrievalItem): RetrievalItem {
    this.#database.driver.prepare(`
      INSERT INTO retrieval_item_record (
        workspace_id, item_id, canonical_key, kind, provider_id, source_id,
        title, english_title, abstract, takeaway, key_metrics_json, authors_json,
        journal, published_at, url, doi, pmid, pmcid, nct_id, identifiers_json,
        jurisdiction, retention, indexed_in_fts5, blob_sha256, full_text_sections_json,
        retraction_status, is_preprint, published_version_doi, citation_count,
        rights_json, metadata_json, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?
      )
      ON CONFLICT(workspace_id, canonical_key) DO UPDATE SET
        kind = excluded.kind,
        provider_id = excluded.provider_id,
        source_id = COALESCE(excluded.source_id, retrieval_item_record.source_id),
        title = excluded.title,
        english_title = COALESCE(excluded.english_title, retrieval_item_record.english_title),
        abstract = excluded.abstract,
        takeaway = COALESCE(excluded.takeaway, retrieval_item_record.takeaway),
        key_metrics_json = excluded.key_metrics_json,
        authors_json = excluded.authors_json,
        journal = COALESCE(excluded.journal, retrieval_item_record.journal),
        published_at = COALESCE(excluded.published_at, retrieval_item_record.published_at),
        url = COALESCE(excluded.url, retrieval_item_record.url),
        doi = COALESCE(excluded.doi, retrieval_item_record.doi),
        pmid = COALESCE(excluded.pmid, retrieval_item_record.pmid),
        pmcid = COALESCE(excluded.pmcid, retrieval_item_record.pmcid),
        nct_id = COALESCE(excluded.nct_id, retrieval_item_record.nct_id),
        identifiers_json = excluded.identifiers_json,
        jurisdiction = excluded.jurisdiction,
        retention = excluded.retention,
        indexed_in_fts5 = excluded.indexed_in_fts5,
        blob_sha256 = COALESCE(excluded.blob_sha256, retrieval_item_record.blob_sha256),
        full_text_sections_json = excluded.full_text_sections_json,
        retraction_status = excluded.retraction_status,
        is_preprint = excluded.is_preprint,
        published_version_doi = COALESCE(excluded.published_version_doi, retrieval_item_record.published_version_doi),
        citation_count = COALESCE(excluded.citation_count, retrieval_item_record.citation_count),
        rights_json = excluded.rights_json,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `).run(
      item.workspaceId,
      item.id,
      item.canonicalKey,
      item.kind,
      item.providerId,
      item.sourceId ?? null,
      item.title,
      item.englishTitle ?? null,
      item.abstract,
      item.takeaway ?? null,
      JSON.stringify(item.keyMetrics),
      JSON.stringify(item.authors),
      item.journal ?? null,
      item.publishedAt ?? null,
      item.url ?? null,
      item.identifiers.doi ?? null,
      item.identifiers.pmid ?? null,
      item.identifiers.pmcid ?? null,
      item.identifiers.nctId ?? null,
      JSON.stringify(item.identifiers),
      item.jurisdiction,
      item.retention,
      item.indexedInFts5 ? 1 : 0,
      item.blobSha256 ?? null,
      JSON.stringify(item.fullTextSections),
      item.retractionStatus,
      item.isPreprint ? 1 : 0,
      item.publishedVersionDoi ?? null,
      item.citationCount ?? null,
      JSON.stringify(item.rights),
      JSON.stringify(item.metadata),
      item.createdAt,
      item.updatedAt,
    )

    const saved = this.findByCanonicalOrId(item.workspaceId, { canonicalKey: item.canonicalKey })
    return saved ?? item
  }

  list(
    workspaceId: string,
    options: { readonly limit?: number | undefined; readonly retention?: RetrievalRetentionTier | undefined } = {},
  ): readonly RetrievalItem[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 10_000)
    const rows = options.retention
      ? (this.#database.driver
          .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? AND retention = ? ORDER BY updated_at DESC LIMIT ?')
          .all(workspaceId, options.retention, limit) as RawItemRow[])
      : (this.#database.driver
          .prepare('SELECT * FROM retrieval_item_record WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?')
          .all(workspaceId, limit) as RawItemRow[])
    return rows.map(mapItemRow)
  }

  /* ========================= Shared Retrieval Sources ========================= */
  listSources(workspaceId: string): readonly RetrievalSourceRecord[] {
    const rows = this.#database.driver
      .prepare('SELECT * FROM retrieval_source WHERE workspace_id = ? ORDER BY updated_at DESC')
      .all(workspaceId) as RawSourceRow[]
    return rows.map(mapSourceRow)
  }

  getSource(workspaceId: string, sourceId: string): RetrievalSourceRecord | undefined {
    const row = this.#database.driver
      .prepare('SELECT * FROM retrieval_source WHERE workspace_id = ? AND source_id = ?')
      .get(workspaceId, sourceId) as RawSourceRow | undefined
    return row ? mapSourceRow(row) : undefined
  }

  getOrCreateSource(workspaceId: string, input: UpsertRetrievalSourceInput, nowIso: string): RetrievalSourceRecord {
    const existing = this.#database.driver
      .prepare('SELECT * FROM retrieval_source WHERE workspace_id = ? AND provider_id = ? AND stable_key = ?')
      .get(workspaceId, input.providerId, input.stableKey) as RawSourceRow | undefined
    if (existing) return mapSourceRow(existing)

    const sourceId = `rsrc_${randomUUID().slice(0, 12)}`
    this.#database.driver.prepare(`
      INSERT INTO retrieval_source (
        source_id, workspace_id, kind, provider_id, name, stable_key, config_json,
        last_status, consecutive_failures, total_items_synced, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'idle', 0, 0, ?, ?)
    `).run(
      sourceId,
      workspaceId,
      input.kind,
      input.providerId,
      input.name,
      input.stableKey,
      JSON.stringify(input.config ?? {}),
      nowIso,
      nowIso,
    )
    return this.getSource(workspaceId, sourceId)!
  }

  recordSourceSyncResult(
    workspaceId: string,
    sourceId: string,
    patch: {
      readonly status: 'ok' | 'error'
      readonly syncCursor: string | null
      readonly etag: string | null
      readonly lastModified: string | null
      readonly watermark: string | null
      readonly newItemsCount: number
      readonly errorMessage?: string | null | undefined
      readonly attemptedAt: string
    },
  ): RetrievalSourceRecord {
    const current = this.getSource(workspaceId, sourceId)
    if (!current) {
      throw new Error(`Retrieval source "${sourceId}" not found in workspace "${workspaceId}"`)
    }

    // Critical safety invariant: NEVER advance `last_success_watermark` on error
    const nextWatermark = patch.status === 'ok'
      ? (patch.watermark ?? current.lastSuccessWatermark)
      : current.lastSuccessWatermark
    const nextFailures = patch.status === 'ok' ? 0 : current.consecutiveFailures + 1
    const nextTotal = current.totalItemsSynced + Math.max(0, patch.newItemsCount)

    this.#database.driver.prepare(`
      UPDATE retrieval_source SET
        sync_cursor = ?,
        etag = ?,
        last_modified = ?,
        last_success_watermark = ?,
        last_attempt_at = ?,
        last_status = ?,
        last_error = ?,
        consecutive_failures = ?,
        total_items_synced = ?,
        updated_at = ?
      WHERE workspace_id = ? AND source_id = ?
    `).run(
      patch.status === 'ok' ? patch.syncCursor : current.syncCursor,
      patch.status === 'ok' ? patch.etag : current.etag,
      patch.status === 'ok' ? patch.lastModified : current.lastModified,
      nextWatermark,
      patch.attemptedAt,
      patch.status,
      patch.status === 'ok' ? null : (patch.errorMessage ?? 'Unknown sync error'),
      nextFailures,
      nextTotal,
      patch.attemptedAt,
      workspaceId,
      sourceId,
    )

    return this.getSource(workspaceId, sourceId)!
  }
}
