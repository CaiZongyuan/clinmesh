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
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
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
import type {
  CheckStudyFeasibilityRequest,
  CreateResearchExperimentRequest,
  CreateResearchProjectRequest,
  ExperimentMetricItem,
  ExperimentSubgroupRow,
  Layer2VerifierVerdict,
  LockedDatasetEntry,
  RegisterResearchModelRequest,
  ResearchAppDraftHandoffResponse,
  ResearchBundleArchiveResponse,
  ResearchExperiment,
  ResearchModelRegistryEntry,
  ResearchModelRegistryStatus,
  ResearchOpenArtifactHandoffResponse,
  ResearchProject,
  StudyFeasibilityReport,
  StudyProtocol,
  UpdateResearchProjectRequest,
  VerifierGateCheck,
  VerifyAndBundleExperimentRequest,
  VerifyAndBundleExperimentResponse,
} from '@clinmesh/contracts/research-studio'
import type {
  ActorFeedStatus,
  CreateResearchSubscriptionRequest,
  ResearchActorFeedItem,
  ResearchDigest,
  ResearchPushMode,
  ResearchSubscription,
} from '@clinmesh/contracts/retrieval'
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
 * Strictly isolated, read-only input passed to the Layer 2 methodology reviewer.
 * Contains ZERO conversation history, ZERO write tools, and ZERO raw patient rows.
 */
export interface IsolatedResearchReviewInput {
  readonly protocol: StudyProtocol
  readonly datasetLock: readonly LockedDatasetEntry[]
  readonly analysisCodeSummary: string
  readonly sanitizedAggregateMetrics: readonly ExperimentMetricItem[]
  readonly subgroups: readonly ExperimentSubgroupRow[]
  readonly layer1Checks: readonly VerifierGateCheck[]
}

export interface IsolatedResearchReviewOutput {
  readonly verdict: Layer2VerifierVerdict
  readonly methodologyLimitations: readonly string[]
  readonly counterexamples: readonly string[]
  readonly recommendations: readonly string[]
}

/**
 * Injectable narrow port for Layer 2 isolated read-only LLM methodology review.
 */
export interface IsolatedResearchReviewerLlmPort {
  readonly modelId: string
  reviewIsolatedReadOnly(input: IsolatedResearchReviewInput): Promise<IsolatedResearchReviewOutput>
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

export interface ListResearchModelsFilter {
  readonly projectId?: string | undefined
  readonly status?: ResearchModelRegistryStatus | undefined
}

export interface ResearchProjectDetailView {
  readonly project: ResearchProject
  readonly experiments: readonly ResearchExperiment[]
  readonly models: readonly ResearchModelRegistryEntry[]
  readonly clinicalFirewallNotice: typeof RESEARCH_CLINICAL_FIREWALL_NOTICE
}

export interface ResearchRadarPort {
  listActorFeed(
    actor: ResearchActorContext,
    options?: { readonly status?: ActorFeedStatus | 'all' | undefined; readonly limit?: number | undefined },
  ): readonly ResearchActorFeedItem[]
  updateActorFeedItem(
    actor: ResearchActorContext,
    feedItemId: string,
    patch: { readonly status?: ActorFeedStatus | undefined; readonly starred?: boolean | undefined },
  ): ResearchActorFeedItem
  listSubscriptions(actor: ResearchActorContext): readonly ResearchSubscription[]
  createSubscription(
    actor: ResearchActorContext,
    input: CreateResearchSubscriptionRequest,
  ): ResearchSubscription
  updateSubscription(
    actor: ResearchActorContext,
    subscriptionId: string,
    patch: {
      readonly enabled?: boolean | undefined
      readonly pushMode?: ResearchPushMode | undefined
      readonly filterKeywords?: readonly string[] | undefined
      readonly cadence?: string | undefined
    },
  ): ResearchSubscription
  deleteSubscription(
    actor: ResearchActorContext,
    subscriptionId: string,
  ): { readonly deleted: boolean; readonly subscriptionId: string }
  listDigests(actor: ResearchActorContext): readonly ResearchDigest[]
  generateDigest(
    workspaceId: string,
    actorId: string,
    period: 'daily' | 'weekly',
  ): Promise<ResearchDigest>
}

export interface ResearchPort {
  readonly radar?: ResearchRadarPort | undefined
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

  // ── Phase 2: Research Studio, Research Bundles & Two-Layer Independent Verifier ──
  listProjects(actor: ResearchActorContext): ResearchProject[]
  getProjectDetail(actor: ResearchActorContext, projectId: string): ResearchProjectDetailView
  createProject(actor: ResearchActorContext, input: CreateResearchProjectRequest): ResearchProject
  updateProject(
    actor: ResearchActorContext,
    projectId: string,
    patch: UpdateResearchProjectRequest,
  ): ResearchProject
  deleteProject(actor: ResearchActorContext, projectId: string): {
    readonly deleted: true
    readonly projectId: string
    readonly clinicalFirewallNotice: typeof RESEARCH_CLINICAL_FIREWALL_NOTICE
  }
  evaluateProtocolFeasibility(
    actor: ResearchActorContext,
    protocol: StudyProtocol,
  ): Promise<StudyFeasibilityReport>
  checkProjectFeasibility(
    actor: ResearchActorContext,
    projectId: string,
    input?: CheckStudyFeasibilityRequest,
  ): Promise<StudyFeasibilityReport>
  listExperiments(actor: ResearchActorContext, projectId: string): ResearchExperiment[]
  getExperiment(actor: ResearchActorContext, experimentId: string): ResearchExperiment
  createExperiment(
    actor: ResearchActorContext,
    projectId: string,
    input: CreateResearchExperimentRequest,
  ): ResearchExperiment
  verifyAndBundleExperiment(
    actor: ResearchActorContext,
    experimentId: string,
    input?: VerifyAndBundleExperimentRequest,
  ): Promise<VerifyAndBundleExperimentResponse>
  getExperimentBundle(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchBundleArchiveResponse>
  handoffAppDraft(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchAppDraftHandoffResponse>
  handoffOpenArtifact(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchOpenArtifactHandoffResponse>
  listModels(
    actor: ResearchActorContext,
    filter?: ListResearchModelsFilter,
  ): ResearchModelRegistryEntry[]
  registerModel(
    actor: ResearchActorContext,
    input: RegisterResearchModelRequest,
  ): ResearchModelRegistryEntry

  close(): Promise<void>
}

export const RESEARCH_PORT: PortToken<ResearchPort> = createPortToken<ResearchPort>(
  'research',
  {
    owner: 'research',
    description: 'Research & Guideline Intelligence, Research Studio, Research Bundles & Two-Layer Independent Verifier (Clinical Knowledge Firewall enforced)',
  },
)
