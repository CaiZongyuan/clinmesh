import type {
  AcademicApiSourceKind,
  AcquireWebRequest,
  AcquireWebResponse,
  CreateEvidenceRecordRequest,
  CreateResearchTopicRequest,
  EvidenceRecord,
  GuidelineSearchItem,
  LlmWikiPage,
  LlmWikiSearchHit,
  OfflineKnowledgeCandidateDraft,
  ResearchPaper,
  ResearchReadingStatus,
  ResearchSourceConfig,
  ResearchTopic,
  SaveResearchPaperRequest,
  SyncResearchTopicResponse,
  UnifiedResearchSearchResult,
  UpdateEvidenceRecordRequest,
  UpdatePaperStatusRequest,
  UpdateResearchSourceConfigRequest,
  UpdateResearchTopicRequest,
  UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import { createPortToken, type PortToken } from '../../kernel/index.ts'

export interface ResearchActorContext {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly displayName?: string
}

/**
 * Narrow read-only adapter over ClinMesh's 58-source offline GuidelineCorpus SQLite.
 * Injected from composition/runtime so the `research` module has ZERO direct imports
 * from `cds`, `case-simulation`, `outpatient`, `inpatient`, or `infrastructure/sqlite`.
 */
export interface ResearchGuidelineReadPort {
  search(
    query: string,
    options?: {
      readonly population?: 'adult' | 'pediatric' | 'all-only'
      readonly limit?: number
    },
  ): readonly GuidelineSearchItem[]
  sourceCount(): number
  isAvailable(): boolean
}

/**
 * Write-only secret update payload routed to a protected local secret store
 * (never persisted in Operational SQLite or returned in API responses).
 */
export interface ResearchSecretsUpdate {
  readonly pubmedApiKey?: string | null | undefined
  readonly firecrawlApiKey?: string | null | undefined
  readonly trustedFirecrawlBaseUrl?: string | null | undefined
}

/**
 * Narrow secret resolver for optional external academic / Firecrawl API keys.
 * Secrets stay in environment variables or a protected local secret file (`0o600`),
 * never in Operational SQLite and never returned raw in HTTP responses.
 */
export interface ResearchSecretsPort {
  getPubmedApiKey(): string | undefined
  getFirecrawlApiKey(): string | undefined
  isTrustedFirecrawlBaseUrl?(normalizedBaseUrl: string): boolean
  setSecrets?(input: ResearchSecretsUpdate): void
}

export interface UnifiedResearchSearchOptions {
  readonly query: string
  readonly sources?: readonly AcademicApiSourceKind[] | undefined
  readonly includeExternal?: boolean | undefined
  readonly includeSaved?: boolean | undefined
  readonly includeGuidelines?: boolean | undefined
  readonly limitPerSource?: number | undefined
  readonly population?: 'adult' | 'pediatric' | 'all-only' | undefined
}

export interface ListResearchPapersFilter {
  readonly topicId?: string | undefined
  readonly readingStatus?: ResearchReadingStatus | undefined
  readonly query?: string | undefined
  readonly limit?: number | undefined
}

export interface ListEvidenceFilter {
  readonly paperId?: string | undefined
  readonly reviewStatus?: 'draft' | 'reviewed' | 'rejected' | undefined
  readonly query?: string | undefined
}

export interface ResearchPort {
  getSourceConfig(actor: ResearchActorContext): ResearchSourceConfig
  updateSourceConfig(
    actor: ResearchActorContext,
    input: UpdateResearchSourceConfigRequest,
  ): ResearchSourceConfig

  unifiedSearch(
    actor: ResearchActorContext,
    options: UnifiedResearchSearchOptions,
  ): Promise<UnifiedResearchSearchResult>

  listTopics(actor: ResearchActorContext): ResearchTopic[]
  createTopic(actor: ResearchActorContext, input: CreateResearchTopicRequest): ResearchTopic
  updateTopic(
    actor: ResearchActorContext,
    topicId: string,
    input: UpdateResearchTopicRequest,
  ): ResearchTopic
  deleteTopic(actor: ResearchActorContext, topicId: string): { readonly deleted: true; readonly topicId: string }
  syncTopic(actor: ResearchActorContext, topicId: string): Promise<SyncResearchTopicResponse>

  listPapers(actor: ResearchActorContext, filter?: ListResearchPapersFilter): ResearchPaper[]
  getPaper(actor: ResearchActorContext, paperId: string): ResearchPaper
  savePaper(actor: ResearchActorContext, input: SaveResearchPaperRequest): {
    readonly paper: ResearchPaper
    readonly action: 'inserted' | 'updated' | 'deduplicated'
  }
  updatePaperStatus(
    actor: ResearchActorContext,
    paperId: string,
    input: UpdatePaperStatusRequest,
  ): ResearchPaper

  acquireWebDocument(actor: ResearchActorContext, input: AcquireWebRequest): Promise<AcquireWebResponse>

  listEvidence(actor: ResearchActorContext, filter?: ListEvidenceFilter): EvidenceRecord[]
  createEvidence(actor: ResearchActorContext, input: CreateEvidenceRecordRequest): EvidenceRecord
  updateEvidence(
    actor: ResearchActorContext,
    evidenceId: string,
    input: UpdateEvidenceRecordRequest,
  ): EvidenceRecord
  exportOfflineKnowledgeCandidateDraft(
    actor: ResearchActorContext,
    evidenceId: string,
  ): OfflineKnowledgeCandidateDraft

  listWikiPages(
    actor: ResearchActorContext,
    query?: string,
  ): {
    readonly pages: readonly LlmWikiPage[]
    readonly hits?: readonly LlmWikiSearchHit[] | undefined
  }
  getWikiPage(actor: ResearchActorContext, slug: string): LlmWikiPage
  upsertWikiPage(
    actor: ResearchActorContext,
    slug: string,
    input: UpsertLlmWikiPageRequest,
  ): LlmWikiPage
  deleteWikiPage(actor: ResearchActorContext, slug: string): { readonly deleted: true; readonly slug: string }

  close(): Promise<void>
}

export const RESEARCH_PORT: PortToken<ResearchPort> = createPortToken<ResearchPort>(
  'research',
  {
    owner: 'research',
    description: 'Research & Guideline Intelligence (Unified Papers + Offline Guidelines, Evidence Records, LLM Wiki, Clinical Knowledge Firewall)',
  },
)
