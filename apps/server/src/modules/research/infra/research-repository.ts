import { randomUUID } from 'node:crypto'
import {
  academicApiSourceKindSchema,
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  researchEvidenceReviewStatusSchema,
  researchPaperSectionSchema,
  researchReadingStatusSchema,
  researchRefreshPolicySchema,
  researchRetractionStatusSchema,
  researchSourceKindSchema,
  researchStudyDesignSchema,
  type CreateResearchTopicRequest,
  type EvidenceRecord,
  type ExternalPaperCandidate,
  type LlmWikiPage,
  type ResearchPaper,
  type ResearchReadingStatus,
  type ResearchSourceConfig,
  type ResearchTopic,
  type UpdateResearchTopicRequest,
} from '@clinmesh/contracts/research'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import {
  computePaperCanonicalKey,
  mergePaperMetadata,
  normalizeArxivId,
  normalizeDoi,
  normalizeNctId,
  normalizePmcid,
  normalizePmid,
  stripArxivVersion,
} from '../domain/paper-dedup.ts'
import { buildWikiSearchText } from '../domain/wiki-search.ts'

const stringArraySchema = z.array(z.string())
const sectionArraySchema = z.array(researchPaperSectionSchema)
const enabledSourcesSchema = z.array(academicApiSourceKindSchema)

const persistedNonSecretConfigSchema = z.object({
  pubmed: z.object({
    enabled: z.boolean().default(true),
    email: z.string().trim().email().optional(),
  }).strict().default({ enabled: true }),
  europePmc: z.object({
    enabled: z.boolean().default(true),
    preferFullTextXml: z.boolean().default(true),
  }).strict().default({ enabled: true, preferFullTextXml: true }),
  openalex: z.object({
    enabled: z.boolean().default(true),
    mailto: z.string().trim().email().optional(),
  }).strict().default({ enabled: true }),
  clinicalTrials: z.object({
    enabled: z.boolean().default(true),
  }).strict().default({ enabled: true }),
  preprints: z.object({
    enabled: z.boolean().default(true),
    includeArxiv: z.boolean().default(true),
    includeBiorxiv: z.boolean().default(true),
    includeMedrxiv: z.boolean().default(true),
  }).strict().default({ enabled: true, includeArxiv: true, includeBiorxiv: true, includeMedrxiv: true }),
  zoteroLocal: z.object({
    enabled: z.boolean().default(false),
    baseUrl: z.string().trim().url().default('http://127.0.0.1:23119'),
  }).strict().default({ enabled: false, baseUrl: 'http://127.0.0.1:23119' }),
  firecrawl: z.object({
    enabled: z.boolean().default(false),
    baseUrl: z.string().trim().url().optional(),
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(100).default([]),
  }).strict().default({ enabled: false, allowedDomains: [] }),
}).strict()

export type PersistedNonSecretSourceConfig = z.infer<typeof persistedNonSecretConfigSchema>

export function defaultPersistedSourceConfig(): PersistedNonSecretSourceConfig {
  return persistedNonSecretConfigSchema.parse({})
}

const topicRowSchema = z.object({
  topic_id: z.string(),
  workspace_id: z.string(),
  owner_actor_id: z.string(),
  title: z.string(),
  description: z.string(),
  queries_json: z.string(),
  preferred_journals_json: z.string(),
  mesh_terms_json: z.string(),
  related_dataset_ids_json: z.string(),
  enabled_sources_json: z.string(),
  refresh_policy: z.string(),
  last_synced_at: z.string().nullable(),
  deleted: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
})
type TopicRow = z.infer<typeof topicRowSchema>

const paperRowSchema = z.object({
  paper_id: z.string(),
  workspace_id: z.string(),
  pmid: z.string().nullable(),
  doi: z.string().nullable(),
  pmcid: z.string().nullable(),
  arxiv_id: z.string().nullable(),
  nct_id: z.string().nullable(),
  canonical_key: z.string(),
  source_kind: z.string(),
  title: z.string(),
  abstract: z.string(),
  authors_json: z.string(),
  journal: z.string().nullable(),
  published_date: z.string().nullable(),
  url: z.string().nullable(),
  version_label: z.string().nullable(),
  is_preprint: z.number(),
  retraction_status: z.string(),
  citation_count: z.number().nullable(),
  full_text_license: z.string().nullable(),
  full_text_available: z.number(),
  full_text_sections_json: z.string(),
  reading_status: z.string(),
  feedback_notes: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})
type PaperRow = z.infer<typeof paperRowSchema>

const evidenceRowSchema = z.object({
  evidence_id: z.string(),
  workspace_id: z.string(),
  paper_id: z.string().nullable(),
  guideline_id: z.string().nullable(),
  claim: z.string(),
  population: z.string().nullable(),
  intervention: z.string().nullable(),
  comparator: z.string().nullable(),
  outcome: z.string().nullable(),
  study_design: z.string(),
  effect_estimate: z.string().nullable(),
  confidence_interval: z.string().nullable(),
  limitations: z.string(),
  source_locator: z.string(),
  source_quote: z.string().nullable(),
  review_status: z.string(),
  contradiction_flags_json: z.string(),
  clinical_firewall_notice: z.string(),
  created_by_actor_id: z.string(),
  reviewed_by_actor_id: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})
type EvidenceRow = z.infer<typeof evidenceRowSchema>

const wikiRowSchema = z.object({
  page_id: z.string(),
  workspace_id: z.string(),
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  markdown_body: z.string(),
  tags_json: z.string(),
  source_paper_ids_json: z.string(),
  evidence_record_ids_json: z.string(),
  search_text: z.string(),
  clinical_firewall_notice: z.string(),
  updated_by_actor_id: z.string(),
  version: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
})
type WikiRow = z.infer<typeof wikiRowSchema>

const sourceConfigRowSchema = z.object({
  workspace_id: z.string(),
  config_json: z.string(),
  updated_by_actor_id: z.string(),
  updated_at: z.string(),
})

const topicCountRowsSchema = z.array(z.object({
  topic_id: z.string(),
  cnt: z.number(),
}))

const countRowSchema = z.object({
  cnt: z.number(),
})

const paperTopicLinkRowsSchema = z.array(z.object({
  paper_id: z.string(),
  topic_id: z.string(),
}))

function escapeLikePattern(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function mapTopicRow(row: TopicRow, paperCount: number): ResearchTopic {
  return {
    id: row.topic_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_actor_id,
    title: row.title,
    description: row.description,
    queries: stringArraySchema.parse(JSON.parse(row.queries_json)),
    preferredJournals: stringArraySchema.parse(JSON.parse(row.preferred_journals_json)),
    meshTerms: stringArraySchema.parse(JSON.parse(row.mesh_terms_json)),
    relatedDatasetIds: stringArraySchema.parse(JSON.parse(row.related_dataset_ids_json)),
    enabledSources: enabledSourcesSchema.parse(JSON.parse(row.enabled_sources_json)),
    refreshPolicy: researchRefreshPolicySchema.parse(row.refresh_policy),
    lastSyncedAt: row.last_synced_at,
    paperCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapPaperRow(row: PaperRow, topicIds: string[]): ResearchPaper {
  return {
    id: row.paper_id,
    workspaceId: row.workspace_id,
    pmid: row.pmid,
    doi: row.doi,
    pmcid: row.pmcid,
    arxivId: row.arxiv_id,
    nctId: row.nct_id,
    sourceKind: researchSourceKindSchema.parse(row.source_kind),
    title: row.title,
    abstract: row.abstract,
    authors: stringArraySchema.parse(JSON.parse(row.authors_json)),
    journal: row.journal,
    publishedDate: row.published_date,
    url: row.url,
    versionLabel: row.version_label,
    isPreprint: row.is_preprint === 1,
    retractionStatus: researchRetractionStatusSchema.parse(row.retraction_status),
    citationCount: row.citation_count,
    fullTextLicense: row.full_text_license,
    fullTextAvailable: row.full_text_available === 1,
    fullTextSections: sectionArraySchema.parse(JSON.parse(row.full_text_sections_json)),
    readingStatus: researchReadingStatusSchema.parse(row.reading_status),
    feedbackNotes: row.feedback_notes,
    topicIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapEvidenceRow(row: EvidenceRow): EvidenceRecord {
  return {
    id: row.evidence_id,
    workspaceId: row.workspace_id,
    paperId: row.paper_id,
    guidelineId: row.guideline_id,
    claim: row.claim,
    population: row.population,
    intervention: row.intervention,
    comparator: row.comparator,
    outcome: row.outcome,
    studyDesign: researchStudyDesignSchema.parse(row.study_design),
    effectEstimate: row.effect_estimate,
    confidenceInterval: row.confidence_interval,
    limitations: row.limitations,
    sourceLocator: row.source_locator,
    sourceQuote: row.source_quote,
    reviewStatus: researchEvidenceReviewStatusSchema.parse(row.review_status),
    contradictionFlags: stringArraySchema.parse(JSON.parse(row.contradiction_flags_json)),
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    createdByActorId: row.created_by_actor_id,
    reviewedByActorId: row.reviewed_by_actor_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapWikiRow(row: WikiRow): LlmWikiPage {
  return {
    id: row.page_id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    markdownBody: row.markdown_body,
    tags: stringArraySchema.parse(JSON.parse(row.tags_json)),
    sourcePaperIds: stringArraySchema.parse(JSON.parse(row.source_paper_ids_json)),
    evidenceRecordIds: stringArraySchema.parse(JSON.parse(row.evidence_record_ids_json)),
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    updatedByActorId: row.updated_by_actor_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  }
}

/**
 * Single-module SQLite repository exclusively owning the 6 `research_*` tables.
 * All records are workspace-scoped and persist across Epoch resets.
 */
export class ResearchRepository {
  readonly #db: ClinMeshDatabase['driver']

  constructor(database: ClinMeshDatabase) {
    this.#db = database.driver
  }

  // --- Source Connector Config (non-secret only) ---

  getSourceConfig(workspaceId: string): {
    readonly config: PersistedNonSecretSourceConfig
    readonly updatedAt?: string | undefined
  } {
    const rawRow = this.#db
      .prepare('SELECT * FROM research_source_config WHERE workspace_id = ?')
      .get(workspaceId)
    if (rawRow === undefined) {
      return { config: defaultPersistedSourceConfig() }
    }
    const row = sourceConfigRowSchema.parse(rawRow)
    return {
      config: persistedNonSecretConfigSchema.parse(JSON.parse(row.config_json)),
      updatedAt: row.updated_at,
    }
  }

  saveSourceConfig(
    workspaceId: string,
    actorId: string,
    config: PersistedNonSecretSourceConfig,
  ): { readonly config: PersistedNonSecretSourceConfig; readonly updatedAt: string } {
    const validated = persistedNonSecretConfigSchema.parse(config)
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO research_source_config (workspace_id, config_json, updated_by_actor_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           config_json = excluded.config_json,
           updated_by_actor_id = excluded.updated_by_actor_id,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, JSON.stringify(validated), actorId, now)
    return { config: validated, updatedAt: now }
  }

  // --- Topics ---

  #topicPaperCounts(workspaceId: string): Map<string, number> {
    const rows = topicCountRowsSchema.parse(
      this.#db
        .prepare(
          `SELECT topic_id, COUNT(*) AS cnt
           FROM research_paper_collection
           WHERE workspace_id = ?
           GROUP BY topic_id`,
        )
        .all(workspaceId),
    )
    return new Map(rows.map(r => [r.topic_id, r.cnt]))
  }

  listTopics(workspaceId: string): ResearchTopic[] {
    const rows = z.array(topicRowSchema).parse(
      this.#db
        .prepare(
          `SELECT * FROM research_topic
           WHERE workspace_id = ? AND deleted = 0
           ORDER BY updated_at DESC`,
        )
        .all(workspaceId),
    )
    const counts = this.#topicPaperCounts(workspaceId)
    return rows.map(row => mapTopicRow(row, counts.get(row.topic_id) ?? 0))
  }

  getTopic(workspaceId: string, topicId: string): ResearchTopic | undefined {
    const rawRow = this.#db
      .prepare(
        `SELECT * FROM research_topic
         WHERE workspace_id = ? AND topic_id = ? AND deleted = 0`,
      )
      .get(workspaceId, topicId)
    if (rawRow === undefined) return undefined
    const row = topicRowSchema.parse(rawRow)
    const countRow = countRowSchema.parse(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM research_paper_collection
           WHERE workspace_id = ? AND topic_id = ?`,
        )
        .get(workspaceId, topicId),
    )
    return mapTopicRow(row, countRow.cnt)
  }

  createTopic(
    workspaceId: string,
    ownerActorId: string,
    input: CreateResearchTopicRequest,
  ): ResearchTopic {
    const topicId = `rtop-${randomUUID()}`
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO research_topic (
          topic_id, workspace_id, owner_actor_id, title, description,
          queries_json, preferred_journals_json, mesh_terms_json, related_dataset_ids_json,
          enabled_sources_json, refresh_policy, last_synced_at, deleted, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
      )
      .run(
        topicId,
        workspaceId,
        ownerActorId,
        input.title,
        input.description,
        JSON.stringify(input.queries),
        JSON.stringify(input.preferredJournals),
        JSON.stringify(input.meshTerms),
        JSON.stringify(input.relatedDatasetIds),
        JSON.stringify(input.enabledSources),
        input.refreshPolicy,
        now,
        now,
      )
    return this.getTopic(workspaceId, topicId)!
  }

  updateTopic(
    workspaceId: string,
    topicId: string,
    patch: UpdateResearchTopicRequest,
  ): ResearchTopic | undefined {
    const existing = this.getTopic(workspaceId, topicId)
    if (!existing) return undefined
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `UPDATE research_topic
         SET title = ?, description = ?, queries_json = ?, preferred_journals_json = ?,
             mesh_terms_json = ?, related_dataset_ids_json = ?, enabled_sources_json = ?,
             refresh_policy = ?, updated_at = ?
         WHERE workspace_id = ? AND topic_id = ? AND deleted = 0`,
      )
      .run(
        patch.title ?? existing.title,
        patch.description ?? existing.description,
        JSON.stringify(patch.queries ?? existing.queries),
        JSON.stringify(patch.preferredJournals ?? existing.preferredJournals),
        JSON.stringify(patch.meshTerms ?? existing.meshTerms),
        JSON.stringify(patch.relatedDatasetIds ?? existing.relatedDatasetIds),
        JSON.stringify(patch.enabledSources ?? existing.enabledSources),
        patch.refreshPolicy ?? existing.refreshPolicy,
        now,
        workspaceId,
        topicId,
      )
    return this.getTopic(workspaceId, topicId)
  }

  markTopicSynced(workspaceId: string, topicId: string, syncedAt: string): ResearchTopic | undefined {
    this.#db
      .prepare(
        `UPDATE research_topic
         SET last_synced_at = ?, updated_at = ?
         WHERE workspace_id = ? AND topic_id = ? AND deleted = 0`,
      )
      .run(syncedAt, syncedAt, workspaceId, topicId)
    return this.getTopic(workspaceId, topicId)
  }

  softDeleteTopic(workspaceId: string, topicId: string): boolean {
    const now = new Date().toISOString()
    const res = this.#db
      .prepare(
        `UPDATE research_topic
         SET deleted = 1, updated_at = ?
         WHERE workspace_id = ? AND topic_id = ? AND deleted = 0`,
      )
      .run(now, workspaceId, topicId)
    return res.changes > 0
  }

  // --- Papers & Collections ---

  #topicIdsByPaper(workspaceId: string, paperIds?: readonly string[]): Map<string, string[]> {
    const map = new Map<string, string[]>()
    if (paperIds && paperIds.length === 0) return map
    const rows = paperTopicLinkRowsSchema.parse(
      this.#db
        .prepare(
          `SELECT paper_id, topic_id FROM research_paper_collection
           WHERE workspace_id = ?`,
        )
        .all(workspaceId),
    )
    const allowed = paperIds ? new Set(paperIds) : undefined
    for (const row of rows) {
      if (allowed && !allowed.has(row.paper_id)) continue
      const list = map.get(row.paper_id)
      if (list) list.push(row.topic_id)
      else map.set(row.paper_id, [row.topic_id])
    }
    return map
  }

  getPaper(workspaceId: string, paperId: string): ResearchPaper | undefined {
    const rawRow = this.#db
      .prepare(
        `SELECT * FROM research_paper
         WHERE workspace_id = ? AND paper_id = ?`,
      )
      .get(workspaceId, paperId)
    if (rawRow === undefined) return undefined
    const row = paperRowSchema.parse(rawRow)
    const topics = this.#topicIdsByPaper(workspaceId, [row.paper_id]).get(row.paper_id) ?? []
    return mapPaperRow(row, topics)
  }

  findPaperByIdentity(
    workspaceId: string,
    identity: {
      readonly pmid?: string | null
      readonly doi?: string | null
      readonly pmcid?: string | null
      readonly arxivId?: string | null
      readonly nctId?: string | null
      readonly canonicalKey: string
    },
  ): ResearchPaper | undefined {
    let rawRow: unknown
    if (identity.doi) {
      rawRow = this.#db
        .prepare('SELECT * FROM research_paper WHERE workspace_id = ? AND doi = ?')
        .get(workspaceId, identity.doi)
    }
    if (rawRow === undefined && identity.pmid) {
      rawRow = this.#db
        .prepare('SELECT * FROM research_paper WHERE workspace_id = ? AND pmid = ?')
        .get(workspaceId, identity.pmid)
    }
    if (rawRow === undefined && identity.pmcid) {
      rawRow = this.#db
        .prepare('SELECT * FROM research_paper WHERE workspace_id = ? AND pmcid = ?')
        .get(workspaceId, identity.pmcid)
    }
    if (rawRow === undefined && identity.arxivId) {
      rawRow = this.#db
        .prepare('SELECT * FROM research_paper WHERE workspace_id = ? AND arxiv_id = ?')
        .get(workspaceId, identity.arxivId)
      if (rawRow === undefined) {
        const baseArxiv = stripArxivVersion(identity.arxivId)
        if (baseArxiv) {
          const escapedBase = escapeLikePattern(baseArxiv)
          rawRow = this.#db
            .prepare(
              `SELECT * FROM research_paper
               WHERE workspace_id = ? AND (arxiv_id = ? OR arxiv_id LIKE ? ESCAPE '\\')
               LIMIT 1`,
            )
            .get(workspaceId, baseArxiv, `${escapedBase}v%`)
        }
      }
    }
    if (rawRow === undefined && identity.nctId) {
      rawRow = this.#db
        .prepare('SELECT * FROM research_paper WHERE workspace_id = ? AND nct_id = ?')
        .get(workspaceId, identity.nctId)
    }
    if (rawRow === undefined) {
      rawRow = this.#db
        .prepare('SELECT * FROM research_paper WHERE workspace_id = ? AND canonical_key = ?')
        .get(workspaceId, identity.canonicalKey)
    }
    if (rawRow === undefined) return undefined
    const row = paperRowSchema.parse(rawRow)
    const topics = this.#topicIdsByPaper(workspaceId, [row.paper_id]).get(row.paper_id) ?? []
    return mapPaperRow(row, topics)
  }

  listPapers(
    workspaceId: string,
    filter?: {
      readonly topicId?: string | undefined
      readonly readingStatus?: ResearchReadingStatus | undefined
      readonly query?: string | undefined
      readonly limit?: number | undefined
    },
  ): ResearchPaper[] {
    const limit = Math.min(Math.max(filter?.limit ?? 100, 1), 250)
    const params: unknown[] = [workspaceId]
    const clauses: string[] = ['p.workspace_id = ?']
    let joinSql = ''

    if (filter?.topicId) {
      joinSql = 'JOIN research_paper_collection c ON c.paper_id = p.paper_id AND c.workspace_id = p.workspace_id'
      clauses.push('c.topic_id = ?')
      params.push(filter.topicId)
    }
    if (filter?.readingStatus) {
      clauses.push('p.reading_status = ?')
      params.push(filter.readingStatus)
    }
    if (filter?.query && filter.query.trim().length > 0) {
      const pattern = `%${escapeLikePattern(filter.query.trim().toLowerCase())}%`
      clauses.push(
        "(lower(p.title) LIKE ? ESCAPE '\\' OR lower(p.abstract) LIKE ? ESCAPE '\\' OR lower(coalesce(p.journal, '')) LIKE ? ESCAPE '\\' OR lower(coalesce(p.pmid, '')) LIKE ? ESCAPE '\\' OR lower(coalesce(p.doi, '')) LIKE ? ESCAPE '\\')",
      )
      params.push(pattern, pattern, pattern, pattern, pattern)
    }

    params.push(limit)
    const rows = z.array(paperRowSchema).parse(
      this.#db
        .prepare(
          `SELECT p.* FROM research_paper p
           ${joinSql}
           WHERE ${clauses.join(' AND ')}
           ORDER BY p.updated_at DESC
           LIMIT ?`,
        )
        .all(...params),
    )

    const topicMap = this.#topicIdsByPaper(
      workspaceId,
      rows.map(r => r.paper_id),
    )
    return rows.map(row => mapPaperRow(row, topicMap.get(row.paper_id) ?? []))
  }

  upsertPaper(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly candidate: Omit<ExternalPaperCandidate, 'alreadySaved' | 'savedPaperId'>
    readonly topicId?: string | undefined
    readonly readingStatus?: ResearchReadingStatus | undefined
    readonly feedbackNotes?: string | undefined
  }): { readonly paper: ResearchPaper; readonly action: 'inserted' | 'updated' | 'deduplicated' } {
    const pmid = normalizePmid(input.candidate.pmid)
    const doi = normalizeDoi(input.candidate.doi)
    const pmcid = normalizePmcid(input.candidate.pmcid)
    const arxivId = normalizeArxivId(input.candidate.arxivId)
    const nctId = normalizeNctId(input.candidate.nctId)
    const normalizedCandidate: Omit<ExternalPaperCandidate, 'alreadySaved' | 'savedPaperId'> = {
      ...input.candidate,
      pmid,
      doi,
      pmcid,
      arxivId,
      nctId,
      fullTextSections: input.candidate.fullTextSections ?? [],
    }
    const canonicalKey = computePaperCanonicalKey(normalizedCandidate)
    const now = new Date().toISOString()

    return this.#db.transaction(() => {
      const existing = this.findPaperByIdentity(input.workspaceId, {
        pmid,
        doi,
        pmcid,
        arxivId,
        nctId,
        canonicalKey,
      })

      if (!existing) {
        const paperId = `rpap-${randomUUID()}`
        const readingStatus = input.readingStatus ?? 'unread'
        this.#db
          .prepare(
            `INSERT INTO research_paper (
              paper_id, workspace_id, pmid, doi, pmcid, arxiv_id, nct_id, canonical_key,
              source_kind, title, abstract, authors_json, journal, published_date, url,
              version_label, is_preprint, retraction_status, citation_count,
              full_text_license, full_text_available, full_text_sections_json,
              reading_status, feedback_notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            paperId,
            input.workspaceId,
            pmid,
            doi,
            pmcid,
            arxivId,
            nctId,
            canonicalKey,
            normalizedCandidate.sourceKind,
            normalizedCandidate.title,
            normalizedCandidate.abstract,
            JSON.stringify(normalizedCandidate.authors),
            normalizedCandidate.journal ?? null,
            normalizedCandidate.publishedDate ?? null,
            normalizedCandidate.url ?? null,
            normalizedCandidate.versionLabel ?? null,
            normalizedCandidate.isPreprint ? 1 : 0,
            normalizedCandidate.retractionStatus,
            normalizedCandidate.citationCount ?? null,
            normalizedCandidate.fullTextLicense ?? null,
            normalizedCandidate.fullTextAvailable || normalizedCandidate.fullTextSections.length > 0 ? 1 : 0,
            JSON.stringify(normalizedCandidate.fullTextSections),
            readingStatus,
            input.feedbackNotes ?? null,
            now,
            now,
          )

        if (input.topicId) {
          this.#linkPaperToTopic(input.workspaceId, input.topicId, paperId, input.actorId, readingStatus, input.feedbackNotes ?? null, now)
        }

        return {
          paper: this.getPaper(input.workspaceId, paperId)!,
          action: 'inserted' as const,
        }
      }

      const merged = mergePaperMetadata(existing, normalizedCandidate)

      // Guard against partial unique index collisions when enriching an identifier that already belongs to another row.
      const safePmid = merged.pmid && merged.pmid !== existing.pmid
        ? (this.#db.prepare('SELECT paper_id FROM research_paper WHERE workspace_id = ? AND pmid = ?').get(input.workspaceId, merged.pmid) ? existing.pmid ?? null : merged.pmid)
        : merged.pmid
      const safeDoi = merged.doi && merged.doi !== existing.doi
        ? (this.#db.prepare('SELECT paper_id FROM research_paper WHERE workspace_id = ? AND doi = ?').get(input.workspaceId, merged.doi) ? existing.doi ?? null : merged.doi)
        : merged.doi
      const safePmcid = merged.pmcid && merged.pmcid !== existing.pmcid
        ? (this.#db.prepare('SELECT paper_id FROM research_paper WHERE workspace_id = ? AND pmcid = ?').get(input.workspaceId, merged.pmcid) ? existing.pmcid ?? null : merged.pmcid)
        : merged.pmcid

      if (merged.changed) {
        this.#db
          .prepare(
            `UPDATE research_paper
             SET pmid = ?, doi = ?, pmcid = ?, arxiv_id = ?, nct_id = ?,
                 title = ?, abstract = ?, authors_json = ?, journal = ?, published_date = ?,
                 url = ?, version_label = ?, is_preprint = ?, retraction_status = ?,
                 citation_count = ?, full_text_license = ?, full_text_available = ?,
                 full_text_sections_json = ?, updated_at = ?
             WHERE workspace_id = ? AND paper_id = ?`,
          )
          .run(
            safePmid,
            safeDoi,
            safePmcid,
            merged.arxivId,
            merged.nctId,
            merged.title,
            merged.abstract,
            JSON.stringify(merged.authors),
            merged.journal,
            merged.publishedDate,
            merged.url,
            merged.versionLabel,
            merged.isPreprint ? 1 : 0,
            merged.retractionStatus,
            merged.citationCount,
            merged.fullTextLicense,
            merged.fullTextAvailable ? 1 : 0,
            JSON.stringify(merged.fullTextSections),
            now,
            input.workspaceId,
            existing.id,
          )
      }

      if (input.topicId) {
        this.#linkPaperToTopic(
          input.workspaceId,
          input.topicId,
          existing.id,
          input.actorId,
          existing.readingStatus,
          existing.feedbackNotes ?? null,
          now,
        )
      }

      return {
        paper: this.getPaper(input.workspaceId, existing.id)!,
        action: merged.changed ? ('updated' as const) : ('deduplicated' as const),
      }
    })()
  }

  #linkPaperToTopic(
    workspaceId: string,
    topicId: string,
    paperId: string,
    actorId: string,
    readingStatus: ResearchReadingStatus,
    feedbackNotes: string | null,
    now: string,
  ): void {
    this.#db
      .prepare(
        `INSERT INTO research_paper_collection (
          collection_entry_id, workspace_id, topic_id, paper_id, actor_id,
          reading_status, feedback_notes, added_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, topic_id, paper_id) DO UPDATE SET
          updated_at = excluded.updated_at`,
      )
      .run(`rcol-${randomUUID()}`, workspaceId, topicId, paperId, actorId, readingStatus, feedbackNotes, now, now)
  }

  updatePaperReadingStatus(input: {
    readonly workspaceId: string
    readonly paperId: string
    readonly actorId: string
    readonly readingStatus: ResearchReadingStatus
    readonly feedbackNotes?: string | null | undefined
    readonly topicId?: string | undefined
  }): ResearchPaper | undefined {
    const existing = this.getPaper(input.workspaceId, input.paperId)
    if (!existing) return undefined
    const now = new Date().toISOString()
    const nextNotes = input.feedbackNotes !== undefined ? input.feedbackNotes : (existing.feedbackNotes ?? null)

    this.#db.transaction(() => {
      this.#db
        .prepare(
          `UPDATE research_paper
           SET reading_status = ?, feedback_notes = ?, updated_at = ?
           WHERE workspace_id = ? AND paper_id = ?`,
        )
        .run(input.readingStatus, nextNotes, now, input.workspaceId, input.paperId)

      if (input.topicId) {
        this.#db
          .prepare(
            `UPDATE research_paper_collection
             SET reading_status = ?, feedback_notes = ?, updated_at = ?
             WHERE workspace_id = ? AND topic_id = ? AND paper_id = ?`,
          )
          .run(input.readingStatus, nextNotes, now, input.workspaceId, input.topicId, input.paperId)
      } else {
        this.#db
          .prepare(
            `UPDATE research_paper_collection
             SET reading_status = ?, feedback_notes = ?, updated_at = ?
             WHERE workspace_id = ? AND paper_id = ?`,
          )
          .run(input.readingStatus, nextNotes, now, input.workspaceId, input.paperId)
      }
    })()

    return this.getPaper(input.workspaceId, input.paperId)
  }

  // --- Evidence Records ---

  listEvidence(
    workspaceId: string,
    filter?: {
      readonly paperId?: string | undefined
      readonly reviewStatus?: 'draft' | 'reviewed' | 'rejected' | undefined
      readonly query?: string | undefined
    },
  ): EvidenceRecord[] {
    const clauses = ['workspace_id = ?']
    const params: unknown[] = [workspaceId]
    if (filter?.paperId) {
      clauses.push('paper_id = ?')
      params.push(filter.paperId)
    }
    if (filter?.reviewStatus) {
      clauses.push('review_status = ?')
      params.push(filter.reviewStatus)
    }
    if (filter?.query && filter.query.trim().length > 0) {
      const pattern = `%${escapeLikePattern(filter.query.trim().toLowerCase())}%`
      clauses.push(
        "(lower(claim) LIKE ? ESCAPE '\\' OR lower(coalesce(population, '')) LIKE ? ESCAPE '\\' OR lower(coalesce(intervention, '')) LIKE ? ESCAPE '\\' OR lower(coalesce(outcome, '')) LIKE ? ESCAPE '\\' OR lower(source_locator) LIKE ? ESCAPE '\\')",
      )
      params.push(pattern, pattern, pattern, pattern, pattern)
    }
    const rows = z.array(evidenceRowSchema).parse(
      this.#db
        .prepare(
          `SELECT * FROM research_evidence_record
           WHERE ${clauses.join(' AND ')}
           ORDER BY updated_at DESC`,
        )
        .all(...params),
    )
    return rows.map(mapEvidenceRow)
  }

  getEvidence(workspaceId: string, evidenceId: string): EvidenceRecord | undefined {
    const rawRow = this.#db
      .prepare(
        `SELECT * FROM research_evidence_record
         WHERE workspace_id = ? AND evidence_id = ?`,
      )
      .get(workspaceId, evidenceId)
    return rawRow !== undefined ? mapEvidenceRow(evidenceRowSchema.parse(rawRow)) : undefined
  }

  createEvidence(input: {
    readonly evidenceId: string
    readonly workspaceId: string
    readonly actorId: string
    readonly paperId: string | null
    readonly guidelineId: string | null
    readonly claim: string
    readonly population: string | null
    readonly intervention: string | null
    readonly comparator: string | null
    readonly outcome: string | null
    readonly studyDesign: EvidenceRecord['studyDesign']
    readonly effectEstimate: string | null
    readonly confidenceInterval: string | null
    readonly limitations: string
    readonly sourceLocator: string
    readonly sourceQuote: string | null
    readonly contradictionFlags: readonly string[]
  }): EvidenceRecord {
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO research_evidence_record (
          evidence_id, workspace_id, paper_id, guideline_id, claim,
          population, intervention, comparator, outcome, study_design,
          effect_estimate, confidence_interval, limitations, source_locator, source_quote,
          review_status, contradiction_flags_json, clinical_firewall_notice,
          created_by_actor_id, reviewed_by_actor_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        input.evidenceId,
        input.workspaceId,
        input.paperId,
        input.guidelineId,
        input.claim,
        input.population,
        input.intervention,
        input.comparator,
        input.outcome,
        input.studyDesign,
        input.effectEstimate,
        input.confidenceInterval,
        input.limitations,
        input.sourceLocator,
        input.sourceQuote,
        JSON.stringify(input.contradictionFlags),
        RESEARCH_CLINICAL_FIREWALL_NOTICE,
        input.actorId,
        now,
        now,
      )
    return this.getEvidence(input.workspaceId, input.evidenceId)!
  }

  updateEvidence(input: {
    readonly workspaceId: string
    readonly evidenceId: string
    readonly claim: string
    readonly population: string | null
    readonly intervention: string | null
    readonly comparator: string | null
    readonly outcome: string | null
    readonly studyDesign: EvidenceRecord['studyDesign']
    readonly effectEstimate: string | null
    readonly confidenceInterval: string | null
    readonly limitations: string
    readonly sourceLocator: string
    readonly sourceQuote: string | null
    readonly reviewStatus: EvidenceRecord['reviewStatus']
    readonly reviewedByActorId: string | null
    readonly contradictionFlags: readonly string[]
  }): EvidenceRecord | undefined {
    const now = new Date().toISOString()
    const res = this.#db
      .prepare(
        `UPDATE research_evidence_record
         SET claim = ?, population = ?, intervention = ?, comparator = ?, outcome = ?,
             study_design = ?, effect_estimate = ?, confidence_interval = ?, limitations = ?,
             source_locator = ?, source_quote = ?, review_status = ?, reviewed_by_actor_id = ?,
             contradiction_flags_json = ?, updated_at = ?
         WHERE workspace_id = ? AND evidence_id = ?`,
      )
      .run(
        input.claim,
        input.population,
        input.intervention,
        input.comparator,
        input.outcome,
        input.studyDesign,
        input.effectEstimate,
        input.confidenceInterval,
        input.limitations,
        input.sourceLocator,
        input.sourceQuote,
        input.reviewStatus,
        input.reviewedByActorId,
        JSON.stringify(input.contradictionFlags),
        now,
        input.workspaceId,
        input.evidenceId,
      )
    if (res.changes === 0) return undefined
    return this.getEvidence(input.workspaceId, input.evidenceId)
  }

  // --- LLM Wiki Pages ---

  listWikiPages(workspaceId: string): LlmWikiPage[] {
    const rows = z.array(wikiRowSchema).parse(
      this.#db
        .prepare(
          `SELECT * FROM research_wiki_page
           WHERE workspace_id = ?
           ORDER BY updated_at DESC`,
        )
        .all(workspaceId),
    )
    return rows.map(mapWikiRow)
  }

  getWikiPageBySlug(workspaceId: string, slug: string): LlmWikiPage | undefined {
    const rawRow = this.#db
      .prepare(
        `SELECT * FROM research_wiki_page
         WHERE workspace_id = ? AND slug = ?`,
      )
      .get(workspaceId, slug)
    return rawRow !== undefined ? mapWikiRow(wikiRowSchema.parse(rawRow)) : undefined
  }

  upsertWikiPage(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly slug: string
    readonly title: string
    readonly summary: string
    readonly markdownBody: string
    readonly tags: readonly string[]
    readonly sourcePaperIds: readonly string[]
    readonly evidenceRecordIds: readonly string[]
  }): LlmWikiPage {
    const now = new Date().toISOString()
    const pageId = `rwik-${randomUUID()}`
    const searchText = buildWikiSearchText({
      title: input.title,
      summary: input.summary,
      tags: input.tags,
      markdownBody: input.markdownBody,
    })

    return this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO research_wiki_page (
            page_id, workspace_id, slug, title, summary, markdown_body,
            tags_json, source_paper_ids_json, evidence_record_ids_json,
            search_text, clinical_firewall_notice, updated_by_actor_id,
            version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT(workspace_id, slug) DO UPDATE SET
            title = excluded.title,
            summary = excluded.summary,
            markdown_body = excluded.markdown_body,
            tags_json = excluded.tags_json,
            source_paper_ids_json = excluded.source_paper_ids_json,
            evidence_record_ids_json = excluded.evidence_record_ids_json,
            search_text = excluded.search_text,
            updated_by_actor_id = excluded.updated_by_actor_id,
            version = research_wiki_page.version + 1,
            updated_at = excluded.updated_at`,
        )
        .run(
          pageId,
          input.workspaceId,
          input.slug,
          input.title,
          input.summary,
          input.markdownBody,
          JSON.stringify(input.tags),
          JSON.stringify(input.sourcePaperIds),
          JSON.stringify(input.evidenceRecordIds),
          searchText,
          RESEARCH_CLINICAL_FIREWALL_NOTICE,
          input.actorId,
          now,
          now,
        )
      return this.getWikiPageBySlug(input.workspaceId, input.slug)!
    })()
  }

  deleteWikiPage(workspaceId: string, slug: string): boolean {
    const res = this.#db
      .prepare('DELETE FROM research_wiki_page WHERE workspace_id = ? AND slug = ?')
      .run(workspaceId, slug)
    return res.changes > 0
  }
}

export function hydratePublicSourceConfig(
  persisted: PersistedNonSecretSourceConfig,
  updatedAt: string | undefined,
  secretPresence: { readonly hasPubmedApiKey: boolean; readonly hasFirecrawlApiKey: boolean },
  guidelineStatus?: { readonly available: boolean; readonly sourceCount: number },
): ResearchSourceConfig {
  return {
    pubmed: {
      enabled: persisted.pubmed.enabled,
      ...(persisted.pubmed.email ? { email: persisted.pubmed.email } : {}),
      hasApiKey: secretPresence.hasPubmedApiKey,
    },
    europePmc: {
      enabled: persisted.europePmc.enabled,
      preferFullTextXml: persisted.europePmc.preferFullTextXml,
    },
    openalex: {
      enabled: persisted.openalex.enabled,
      ...(persisted.openalex.mailto ? { mailto: persisted.openalex.mailto } : {}),
    },
    clinicalTrials: {
      enabled: persisted.clinicalTrials.enabled,
    },
    preprints: {
      enabled: persisted.preprints.enabled,
      includeArxiv: persisted.preprints.includeArxiv,
      includeBiorxiv: persisted.preprints.includeBiorxiv,
      includeMedrxiv: persisted.preprints.includeMedrxiv,
    },
    zoteroLocal: {
      enabled: persisted.zoteroLocal.enabled,
      baseUrl: persisted.zoteroLocal.baseUrl,
    },
    firecrawl: {
      enabled: persisted.firecrawl.enabled,
      ...(persisted.firecrawl.baseUrl ? { baseUrl: persisted.firecrawl.baseUrl } : {}),
      allowedDomains: [...persisted.firecrawl.allowedDomains],
      hasApiKey: secretPresence.hasFirecrawlApiKey,
    },
    guidelineCorpusAvailable: guidelineStatus?.available ?? false,
    guidelineSourceCount: guidelineStatus?.sourceCount ?? 0,
    ...(updatedAt ? { updatedAt } : {}),
  }
}
