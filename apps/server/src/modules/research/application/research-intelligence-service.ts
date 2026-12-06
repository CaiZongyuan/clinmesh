import { randomUUID } from 'node:crypto'
import {
  ACADEMIC_API_SOURCE_KINDS,
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  type AcademicApiSourceKind,
  type AcquireWebRequest,
  type AcquireWebResponse,
  type CreateEvidenceRecordRequest,
  type CreateResearchTopicRequest,
  type EvidenceRecord,
  type ExternalPaperCandidate,
  type GuidelineSearchItem,
  type LlmWikiPage,
  type LlmWikiSearchHit,
  type OfflineKnowledgeCandidateDraft,
  type ResearchConnectorStatus,
  type ResearchPaper,
  type ResearchSourceConfig,
  type ResearchTopic,
  type SaveResearchPaperRequest,
  type SyncResearchTopicResponse,
  type UnifiedResearchSearchResult,
  type UpdateEvidenceRecordRequest,
  type UpdatePaperStatusRequest,
  type UpdateResearchSourceConfigRequest,
  type UpdateResearchTopicRequest,
  type UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import type {
  CheckStudyFeasibilityRequest,
  CreateResearchExperimentRequest,
  CreateResearchProjectRequest,
  RegisterResearchModelRequest,
  ResearchAppDraftHandoffResponse,
  ResearchBundleArchiveResponse,
  ResearchExperiment,
  ResearchModelRegistryEntry,
  ResearchOpenArtifactHandoffResponse,
  ResearchProject,
  StudyFeasibilityReport,
  StudyProtocol,
  UpdateResearchProjectRequest,
  VerifyAndBundleExperimentRequest,
  VerifyAndBundleExperimentResponse,
} from '@clinmesh/contracts/research-studio'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { AnalyticsPort } from '../../analytics/ports.ts'
import type { ComputePort } from '../../compute/ports.ts'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import { ResearchError, type ResearchErrorStatus } from '../domain/errors.ts'
import {
  buildOfflineKnowledgeCandidateDraft,
  detectEvidenceContradictions,
} from '../domain/evidence-firewall.ts'
import {
  computePaperCanonicalKey,
  deduplicateExternalCandidates,
} from '../domain/paper-dedup.ts'
import {
  normalizeDomainPattern,
  validateFirecrawlBaseUrl,
  validateZoteroLocalBaseUrl,
} from '../domain/source-url-guard.ts'
import { rankWikiPages, slugifyWikiTitle } from '../domain/wiki-search.ts'
import { ClinicalTrialsConnector } from '../infra/connectors/clinicaltrials-connector.ts'
import { EuropePmcConnector } from '../infra/connectors/europe-pmc-connector.ts'
import { OpenAlexConnector } from '../infra/connectors/openalex-connector.ts'
import { PreprintConnector } from '../infra/connectors/preprint-connector.ts'
import { PubMedConnector } from '../infra/connectors/pubmed-connector.ts'
import type {
  ConnectorPaperCandidate,
  ConnectorSearchOutcome,
  FetchLike,
  LiteratureConnector,
} from '../infra/connectors/types.ts'
import { ZoteroLocalConnector } from '../infra/connectors/zotero-local-connector.ts'
import { createEnvResearchSecretsPort } from '../infra/env-secrets-port.ts'
import {
  FirecrawlAdapterError,
  FirecrawlHttpAdapter,
  type DnsLookupLike,
} from '../infra/firecrawl-adapter.ts'
import {
  hydratePublicSourceConfig,
  ResearchRepository,
  type PersistedNonSecretSourceConfig,
} from '../infra/research-repository.ts'
import type {
  ListEvidenceFilter,
  ListResearchModelsFilter,
  ListResearchPapersFilter,
  ResearchActorContext,
  ResearchGuidelineReadPort,
  ResearchPort,
  ResearchProjectDetailView,
  ResearchSecretsPort,
  UnifiedResearchSearchOptions,
} from '../ports.ts'
import type { IsolatedResearchReviewerLlmPort } from './independent-verifier-service.ts'
import { ResearchStudioService } from './research-studio-service.ts'

export { ResearchError, type ResearchErrorStatus }

const RESEARCH_MUTATION_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
])

function assertAdminRole(actor: ResearchActorContext): void {
  if (actor.roleCode !== 'administrator') {
    throw new ResearchError(
      'RESEARCH_FORBIDDEN',
      '仅管理员（administrator）可修改科研数据源配置与受保护密钥。',
      403,
    )
  }
}

function assertResearchMutationRole(actor: ResearchActorContext): void {
  if (!RESEARCH_MUTATION_ROLES.has(actor.roleCode)) {
    throw new ResearchError(
      'RESEARCH_FORBIDDEN',
      `当前岗位（${actor.roleCode}）无临床科研写操作权限，仅限医生、病案人员或管理员执行。`,
      403,
    )
  }
}

export interface ResearchIntelligenceServiceOptions {
  readonly database: ClinMeshDatabase
  readonly dataGovernance?: DataGovernancePort | undefined
  readonly analytics?: AnalyticsPort | undefined
  readonly compute?: ComputePort | undefined
  readonly layer2Reviewer?: IsolatedResearchReviewerLlmPort | undefined
  readonly guidelineReadPort?: ResearchGuidelineReadPort | undefined
  readonly secretsPort?: ResearchSecretsPort | undefined
  readonly fetchImpl?: FetchLike | undefined
  readonly dnsLookup?: DnsLookupLike | undefined
  readonly connectorMinIntervalMs?: number | undefined
  readonly connectors?: readonly LiteratureConnector[] | undefined
}

const DEFAULT_NOOP_GUIDELINE_PORT: ResearchGuidelineReadPort = {
  search: () => [],
  sourceCount: () => 0,
  isAvailable: () => false,
}

export class ResearchIntelligenceService implements ResearchPort {
  readonly #repo: ResearchRepository
  readonly #guidelinePort: ResearchGuidelineReadPort
  readonly #secretsPort: ResearchSecretsPort
  readonly #fetchImpl: FetchLike
  readonly #connectorMinIntervalMs: number | undefined
  readonly #connectors: ReadonlyMap<AcademicApiSourceKind, LiteratureConnector>
  readonly #firecrawlAdapter: FirecrawlHttpAdapter
  readonly #studio: ResearchStudioService

  constructor(options: ResearchIntelligenceServiceOptions) {
    this.#repo = new ResearchRepository(options.database)
    this.#guidelinePort = options.guidelineReadPort ?? DEFAULT_NOOP_GUIDELINE_PORT
    this.#secretsPort = options.secretsPort ?? createEnvResearchSecretsPort()
    this.#fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.#connectorMinIntervalMs = options.connectorMinIntervalMs

    const connectorList: readonly LiteratureConnector[] = options.connectors ?? [
      new PubMedConnector(),
      new EuropePmcConnector(),
      new OpenAlexConnector(),
      new ClinicalTrialsConnector(),
      new PreprintConnector(),
      new ZoteroLocalConnector(),
    ]
    this.#connectors = new Map(connectorList.map(c => [c.sourceKind, c]))
    this.#firecrawlAdapter = new FirecrawlHttpAdapter(this.#fetchImpl, options.dnsLookup)
    this.#studio = new ResearchStudioService({
      database: options.database,
      dataGovernance: options.dataGovernance,
      analytics: options.analytics,
      compute: options.compute,
      layer2Reviewer: options.layer2Reviewer,
    })
  }

  getSourceConfig(actor: ResearchActorContext): ResearchSourceConfig {
    const stored = this.#repo.getSourceConfig(actor.workspaceId)
    return hydratePublicSourceConfig(
      stored.config,
      stored.updatedAt,
      {
        hasPubmedApiKey: this.#secretsPort.getPubmedApiKey() !== undefined,
        hasFirecrawlApiKey: this.#secretsPort.getFirecrawlApiKey() !== undefined,
      },
      {
        available: this.#guidelinePort.isAvailable(),
        sourceCount: this.#guidelinePort.sourceCount(),
      },
    )
  }

  updateSourceConfig(
    actor: ResearchActorContext,
    input: UpdateResearchSourceConfigRequest,
  ): ResearchSourceConfig {
    assertAdminRole(actor)
    const current = this.#repo.getSourceConfig(actor.workspaceId).config

    const nextZoteroUrl = input.zoteroLocal?.baseUrl ?? current.zoteroLocal.baseUrl
    const zoteroCheck = validateZoteroLocalBaseUrl(nextZoteroUrl)
    if (!zoteroCheck.ok || !zoteroCheck.normalizedUrl) {
      throw new ResearchError(
        'INVALID_ZOTERO_LOCAL_URL',
        zoteroCheck.reason ?? 'Zotero Local 地址必须为本机回环地址。',
        400,
      )
    }

    let nextFirecrawlBaseUrl = current.firecrawl.baseUrl
    if (input.firecrawl?.baseUrl === null) {
      nextFirecrawlBaseUrl = undefined
    } else if (input.firecrawl?.baseUrl !== undefined) {
      const fcCheck = validateFirecrawlBaseUrl(input.firecrawl.baseUrl)
      if (!fcCheck.ok || !fcCheck.normalizedUrl) {
        throw new ResearchError(
          'INVALID_FIRECRAWL_BASE_URL',
          fcCheck.reason ?? 'Firecrawl 端点地址非法。',
          400,
        )
      }
      nextFirecrawlBaseUrl = fcCheck.normalizedUrl
    }

    const pubmedApiKeyProvided = input.pubmed?.apiKey !== undefined
    const firecrawlApiKeyProvided = input.firecrawl?.apiKey !== undefined
    const firecrawlBaseUrlChanged =
      input.firecrawl?.baseUrl !== undefined && nextFirecrawlBaseUrl !== current.firecrawl.baseUrl

    if (pubmedApiKeyProvided || firecrawlApiKeyProvided) {
      if (!this.#secretsPort.setSecrets) {
        throw new ResearchError(
          'SECRETS_STORE_READONLY',
          '当前运行环境未挂载可写本地密钥存储，请在服务端环境变量中配置 NCBI_API_KEY / FIRECRAWL_API_KEY。',
          400,
        )
      }
      let trustedFirecrawlBaseUrl: string | null | undefined
      if (input.firecrawl?.apiKey === null) {
        trustedFirecrawlBaseUrl = null
      } else if (typeof input.firecrawl?.apiKey === 'string') {
        trustedFirecrawlBaseUrl = nextFirecrawlBaseUrl ?? null
      } else if (firecrawlBaseUrlChanged) {
        trustedFirecrawlBaseUrl = null
      }

      this.#secretsPort.setSecrets({
        ...(pubmedApiKeyProvided ? { pubmedApiKey: input.pubmed?.apiKey } : {}),
        ...(firecrawlApiKeyProvided ? { firecrawlApiKey: input.firecrawl?.apiKey } : {}),
        ...(trustedFirecrawlBaseUrl !== undefined ? { trustedFirecrawlBaseUrl } : {}),
      })
    } else if (firecrawlBaseUrlChanged && this.#secretsPort.setSecrets) {
      // Changing Firecrawl baseUrl without re-confirming the API key revokes custom-host key trust
      this.#secretsPort.setSecrets({ trustedFirecrawlBaseUrl: null })
    }

    const nextAllowedDomains = input.firecrawl?.allowedDomains !== undefined
      ? [...new Set(input.firecrawl.allowedDomains.map(normalizeDomainPattern).filter(Boolean))]
      : current.firecrawl.allowedDomains

    const nextPubmedEmail = input.pubmed?.email === null
      ? undefined
      : (input.pubmed?.email ?? current.pubmed.email)

    const nextOpenAlexMailto = input.openalex?.mailto === null
      ? undefined
      : (input.openalex?.mailto ?? current.openalex.mailto)

    const merged: PersistedNonSecretSourceConfig = {
      pubmed: {
        enabled: input.pubmed?.enabled ?? current.pubmed.enabled,
        ...(nextPubmedEmail ? { email: nextPubmedEmail } : {}),
      },
      europePmc: {
        enabled: input.europePmc?.enabled ?? current.europePmc.enabled,
        preferFullTextXml: input.europePmc?.preferFullTextXml ?? current.europePmc.preferFullTextXml,
      },
      openalex: {
        enabled: input.openalex?.enabled ?? current.openalex.enabled,
        ...(nextOpenAlexMailto ? { mailto: nextOpenAlexMailto } : {}),
      },
      clinicalTrials: {
        enabled: input.clinicalTrials?.enabled ?? current.clinicalTrials.enabled,
      },
      preprints: {
        enabled: input.preprints?.enabled ?? current.preprints.enabled,
        includeArxiv: input.preprints?.includeArxiv ?? current.preprints.includeArxiv,
        includeBiorxiv: input.preprints?.includeBiorxiv ?? current.preprints.includeBiorxiv,
        includeMedrxiv: input.preprints?.includeMedrxiv ?? current.preprints.includeMedrxiv,
      },
      zoteroLocal: {
        enabled: input.zoteroLocal?.enabled ?? current.zoteroLocal.enabled,
        baseUrl: zoteroCheck.normalizedUrl,
      },
      firecrawl: {
        enabled: input.firecrawl?.enabled ?? current.firecrawl.enabled,
        ...(nextFirecrawlBaseUrl ? { baseUrl: nextFirecrawlBaseUrl } : {}),
        allowedDomains: nextAllowedDomains,
      },
    }

    const saved = this.#repo.saveSourceConfig(actor.workspaceId, actor.actorId, merged)
    return hydratePublicSourceConfig(
      saved.config,
      saved.updatedAt,
      {
        hasPubmedApiKey: this.#secretsPort.getPubmedApiKey() !== undefined,
        hasFirecrawlApiKey: this.#secretsPort.getFirecrawlApiKey() !== undefined,
      },
      {
        available: this.#guidelinePort.isAvailable(),
        sourceCount: this.#guidelinePort.sourceCount(),
      },
    )
  }

  async unifiedSearch(
    actor: ResearchActorContext,
    options: UnifiedResearchSearchOptions,
  ): Promise<UnifiedResearchSearchResult> {
    const query = options.query.trim()
    const config = this.getSourceConfig(actor)
    const includeExternal = options.includeExternal !== false
    const includeSaved = options.includeSaved !== false
    const includeGuidelines = options.includeGuidelines !== false
    const limitPerSource = Math.min(Math.max(options.limitPerSource ?? 8, 1), 25)

    const sourceStatuses: ResearchConnectorStatus[] = []
    let externalCandidates: ConnectorPaperCandidate[] = []

    if (includeExternal && query.length > 0) {
      const targetSources = options.sources && options.sources.length > 0
        ? options.sources
        : ACADEMIC_API_SOURCE_KINDS

      const outcomes = await Promise.all(
        targetSources.map(async (sourceKind): Promise<ConnectorSearchOutcome> => {
          const connector = this.#connectors.get(sourceKind)
          if (!connector) {
            return {
              source: sourceKind,
              status: 'skipped',
              papers: [],
              message: '连接器未注册',
            }
          }
          return connector.search({
            query,
            limit: limitPerSource,
            config,
            secrets: this.#secretsPort,
            fetchImpl: this.#fetchImpl,
            ...(this.#connectorMinIntervalMs !== undefined
              ? { minIntervalMs: this.#connectorMinIntervalMs }
              : {}),
          })
        }),
      )

      for (const outcome of outcomes) {
        sourceStatuses.push({
          source: outcome.source,
          status: outcome.status,
          count: outcome.papers.length,
          ...(outcome.message ? { message: outcome.message } : {}),
        })
        externalCandidates.push(...outcome.papers)
      }
      externalCandidates = deduplicateExternalCandidates(externalCandidates)
    }

    const savedPapers = includeSaved
      ? this.#repo.listPapers(actor.workspaceId, {
          ...(query.length > 0 ? { query } : {}),
          limit: 50,
        })
      : []

    const externalPapers: ExternalPaperCandidate[] = externalCandidates.map((candidate) => {
      const existing = this.#repo.findPaperByIdentity(actor.workspaceId, {
        pmid: candidate.pmid ?? null,
        doi: candidate.doi ?? null,
        pmcid: candidate.pmcid ?? null,
        arxivId: candidate.arxivId ?? null,
        nctId: candidate.nctId ?? null,
        canonicalKey: computePaperCanonicalKey(candidate),
      })
      return {
        ...candidate,
        alreadySaved: existing !== undefined,
        savedPaperId: existing?.id ?? null,
      }
    })

    let guidelines: GuidelineSearchItem[] = []
    const guidelineCorpusAvailable = this.#guidelinePort.isAvailable()
    const guidelineSourceCount = this.#guidelinePort.sourceCount()

    if (includeGuidelines && query.length > 0) {
      if (guidelineCorpusAvailable) {
        try {
          guidelines = [
            ...this.#guidelinePort.search(query, {
              ...(options.population ? { population: options.population } : {}),
              limit: 8,
            }),
          ]
          sourceStatuses.push({
            source: 'offline-guidelines',
            status: 'ok',
            count: guidelines.length,
          })
        } catch {
          sourceStatuses.push({
            source: 'offline-guidelines',
            status: 'error',
            count: 0,
            message: '离线医学指南全文库检索异常',
          })
        }
      } else {
        sourceStatuses.push({
          source: 'offline-guidelines',
          status: 'skipped',
          count: 0,
          message: '离线医学指南全文库未挂载',
        })
      }
    }

    return {
      query,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      externalPapers,
      savedPapers,
      guidelines,
      guidelineCorpusAvailable,
      guidelineSourceCount,
      sourceStatuses,
      totals: {
        externalPapers: externalPapers.length,
        savedPapers: savedPapers.length,
        guidelines: guidelines.length,
      },
    }
  }

  // --- Topics ---

  listTopics(actor: ResearchActorContext): ResearchTopic[] {
    return this.#repo.listTopics(actor.workspaceId)
  }

  createTopic(actor: ResearchActorContext, input: CreateResearchTopicRequest): ResearchTopic {
    assertResearchMutationRole(actor)
    return this.#repo.createTopic(actor.workspaceId, actor.actorId, input)
  }

  updateTopic(
    actor: ResearchActorContext,
    topicId: string,
    input: UpdateResearchTopicRequest,
  ): ResearchTopic {
    assertResearchMutationRole(actor)
    const updated = this.#repo.updateTopic(actor.workspaceId, topicId, input)
    if (!updated) {
      throw new ResearchError('TOPIC_NOT_FOUND', `科研关注课题 ${topicId} 不存在。`, 404)
    }
    return updated
  }

  deleteTopic(actor: ResearchActorContext, topicId: string): { readonly deleted: true; readonly topicId: string } {
    assertResearchMutationRole(actor)
    const ok = this.#repo.softDeleteTopic(actor.workspaceId, topicId)
    if (!ok) {
      throw new ResearchError('TOPIC_NOT_FOUND', `科研关注课题 ${topicId} 不存在。`, 404)
    }
    return { deleted: true, topicId }
  }

  async syncTopic(actor: ResearchActorContext, topicId: string): Promise<SyncResearchTopicResponse> {
    assertResearchMutationRole(actor)
    const topic = this.#repo.getTopic(actor.workspaceId, topicId)
    if (!topic) {
      throw new ResearchError('TOPIC_NOT_FOUND', `科研关注课题 ${topicId} 不存在。`, 404)
    }

    const config = this.getSourceConfig(actor)
    const sourceStatuses: ResearchConnectorStatus[] = []
    const rawCandidates: ConnectorPaperCandidate[] = []

    for (const query of topic.queries) {
      const outcomes = await Promise.all(
        topic.enabledSources.map(async (sourceKind): Promise<ConnectorSearchOutcome> => {
          const connector = this.#connectors.get(sourceKind)
          if (!connector) {
            return {
              source: sourceKind,
              status: 'skipped',
              papers: [],
              message: '连接器未注册',
            }
          }
          return connector.search({
            query,
            limit: 10,
            config,
            secrets: this.#secretsPort,
            fetchImpl: this.#fetchImpl,
            preferredJournals: topic.preferredJournals,
            meshTerms: topic.meshTerms,
            ...(this.#connectorMinIntervalMs !== undefined
              ? { minIntervalMs: this.#connectorMinIntervalMs }
              : {}),
          })
        }),
      )

      for (const outcome of outcomes) {
        sourceStatuses.push({
          source: outcome.source,
          status: outcome.status,
          count: outcome.papers.length,
          ...(outcome.message ? { message: outcome.message } : {}),
        })
        rawCandidates.push(...outcome.papers)
      }
    }

    const deduped = deduplicateExternalCandidates(rawCandidates)
    let insertedCount = 0
    let updatedCount = 0
    let deduplicatedCount = Math.max(0, rawCandidates.length - deduped.length)
    const syncedPapers: ResearchPaper[] = []

    for (const candidate of deduped) {
      const res = this.#repo.upsertPaper({
        workspaceId: actor.workspaceId,
        actorId: actor.actorId,
        candidate,
        topicId: topic.id,
      })
      if (res.action === 'inserted') insertedCount += 1
      else if (res.action === 'updated') updatedCount += 1
      else deduplicatedCount += 1
      syncedPapers.push(res.paper)
    }

    const syncedAt = new Date().toISOString()
    const updatedTopic = this.#repo.markTopicSynced(actor.workspaceId, topic.id, syncedAt) ?? topic

    return {
      topic: updatedTopic,
      insertedCount,
      updatedCount,
      deduplicatedCount,
      papers: syncedPapers,
      sourceStatuses,
      syncedAt,
    }
  }

  // --- Papers ---

  listPapers(actor: ResearchActorContext, filter?: ListResearchPapersFilter): ResearchPaper[] {
    return this.#repo.listPapers(actor.workspaceId, filter)
  }

  getPaper(actor: ResearchActorContext, paperId: string): ResearchPaper {
    const paper = this.#repo.getPaper(actor.workspaceId, paperId)
    if (!paper) {
      throw new ResearchError('PAPER_NOT_FOUND', `文献 ${paperId} 不存在。`, 404)
    }
    return paper
  }

  savePaper(
    actor: ResearchActorContext,
    input: SaveResearchPaperRequest,
  ): { readonly paper: ResearchPaper; readonly action: 'inserted' | 'updated' | 'deduplicated' } {
    assertResearchMutationRole(actor)
    if (input.topicId) {
      const topic = this.#repo.getTopic(actor.workspaceId, input.topicId)
      if (!topic) {
        throw new ResearchError('TOPIC_NOT_FOUND', `科研关注课题 ${input.topicId} 不存在。`, 404)
      }
    }
    return this.#repo.upsertPaper({
      workspaceId: actor.workspaceId,
      actorId: actor.actorId,
      candidate: input.paper,
      topicId: input.topicId,
      readingStatus: input.readingStatus,
      feedbackNotes: input.feedbackNotes,
    })
  }

  updatePaperStatus(
    actor: ResearchActorContext,
    paperId: string,
    input: UpdatePaperStatusRequest,
  ): ResearchPaper {
    assertResearchMutationRole(actor)
    const updated = this.#repo.updatePaperReadingStatus({
      workspaceId: actor.workspaceId,
      paperId,
      actorId: actor.actorId,
      readingStatus: input.readingStatus,
      feedbackNotes: input.feedbackNotes,
      topicId: input.topicId,
    })
    if (!updated) {
      throw new ResearchError('PAPER_NOT_FOUND', `文献 ${paperId} 不存在。`, 404)
    }
    return updated
  }

  // --- Optional Firecrawl Web Acquisition ---

  async acquireWebDocument(
    actor: ResearchActorContext,
    input: AcquireWebRequest,
  ): Promise<AcquireWebResponse> {
    assertResearchMutationRole(actor)
    if (input.topicId) {
      const topic = this.#repo.getTopic(actor.workspaceId, input.topicId)
      if (!topic) {
        throw new ResearchError('TOPIC_NOT_FOUND', `科研关注课题 ${input.topicId} 不存在。`, 404)
      }
    }

    const config = this.getSourceConfig(actor)
    try {
      const scraped = await this.#firecrawlAdapter.scrapeMarkdown({
        targetUrl: input.url,
        config,
        secrets: this.#secretsPort,
        titleOverride: input.titleOverride,
      })

      let savedPaper: ResearchPaper | null = null
      if (input.saveAsPaper) {
        const upserted = this.#repo.upsertPaper({
          workspaceId: actor.workspaceId,
          actorId: actor.actorId,
          topicId: input.topicId,
          candidate: {
            pmid: null,
            doi: null,
            pmcid: null,
            arxivId: null,
            nctId: null,
            sourceKind: 'web-firecrawl',
            title: scraped.title,
            abstract: scraped.markdown.slice(0, 2_000),
            authors: [],
            journal: scraped.domain,
            publishedDate: new Date().toISOString().slice(0, 10),
            url: scraped.url,
            versionLabel: 'web-snapshot',
            isPreprint: false,
            retractionStatus: 'active',
            citationCount: null,
            fullTextLicense: scraped.licenseNotice,
            fullTextAvailable: true,
            fullTextSections: [...scraped.sections],
          },
        })
        savedPaper = upserted.paper
      }

      return {
        url: scraped.url,
        title: scraped.title,
        markdown: scraped.markdown,
        domain: scraped.domain,
        licenseNotice: scraped.licenseNotice,
        sections: [...scraped.sections],
        savedPaper,
        adapter: 'firecrawl-http',
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      }
    } catch (error) {
      if (error instanceof FirecrawlAdapterError) {
        throw new ResearchError(error.code, error.message, error.status)
      }
      throw error
    }
  }

  // --- Evidence Records (with Clinical Knowledge Firewall) ---

  listEvidence(actor: ResearchActorContext, filter?: ListEvidenceFilter): EvidenceRecord[] {
    return this.#repo.listEvidence(actor.workspaceId, filter)
  }

  createEvidence(
    actor: ResearchActorContext,
    input: CreateEvidenceRecordRequest,
  ): EvidenceRecord {
    assertResearchMutationRole(actor)
    const linkedPaper = input.paperId
      ? this.#repo.getPaper(actor.workspaceId, input.paperId)
      : null
    if (input.paperId && !linkedPaper) {
      throw new ResearchError('PAPER_NOT_FOUND', `关联文献 ${input.paperId} 不存在。`, 404)
    }

    const evidenceId = `revi-${randomUUID()}`
    const existingRecords = this.#repo.listEvidence(actor.workspaceId)
    const contradictionFlags = detectEvidenceContradictions(
      {
        id: evidenceId,
        claim: input.claim,
        population: input.population ?? null,
        intervention: input.intervention ?? null,
        outcome: input.outcome ?? null,
        effectEstimate: input.effectEstimate ?? null,
        paperId: input.paperId ?? null,
      },
      existingRecords,
      linkedPaper,
    )

    return this.#repo.createEvidence({
      evidenceId,
      workspaceId: actor.workspaceId,
      actorId: actor.actorId,
      paperId: input.paperId ?? null,
      guidelineId: input.guidelineId ?? null,
      claim: input.claim,
      population: input.population ?? null,
      intervention: input.intervention ?? null,
      comparator: input.comparator ?? null,
      outcome: input.outcome ?? null,
      studyDesign: input.studyDesign,
      effectEstimate: input.effectEstimate ?? null,
      confidenceInterval: input.confidenceInterval ?? null,
      limitations: input.limitations,
      sourceLocator: input.sourceLocator,
      sourceQuote: input.sourceQuote ?? null,
      contradictionFlags,
    })
  }

  updateEvidence(
    actor: ResearchActorContext,
    evidenceId: string,
    input: UpdateEvidenceRecordRequest,
  ): EvidenceRecord {
    assertResearchMutationRole(actor)
    const existing = this.#repo.getEvidence(actor.workspaceId, evidenceId)
    if (!existing) {
      throw new ResearchError('EVIDENCE_NOT_FOUND', `证据记录 ${evidenceId} 不存在。`, 404)
    }

    const linkedPaper = existing.paperId
      ? this.#repo.getPaper(actor.workspaceId, existing.paperId)
      : null

    const nextClaim = input.claim ?? existing.claim
    const nextPopulation = input.population !== undefined ? input.population : (existing.population ?? null)
    const nextIntervention = input.intervention !== undefined ? input.intervention : (existing.intervention ?? null)
    const nextComparator = input.comparator !== undefined ? input.comparator : (existing.comparator ?? null)
    const nextOutcome = input.outcome !== undefined ? input.outcome : (existing.outcome ?? null)
    const nextEffectEstimate = input.effectEstimate !== undefined ? input.effectEstimate : (existing.effectEstimate ?? null)
    const nextReviewStatus = input.reviewStatus ?? existing.reviewStatus
    const nextReviewedBy = input.reviewStatus !== undefined && input.reviewStatus !== 'draft'
      ? actor.actorId
      : (input.reviewStatus === 'draft' ? null : (existing.reviewedByActorId ?? null))

    const existingRecords = this.#repo.listEvidence(actor.workspaceId)
    const contradictionFlags = detectEvidenceContradictions(
      {
        id: existing.id,
        claim: nextClaim,
        population: nextPopulation,
        intervention: nextIntervention,
        outcome: nextOutcome,
        effectEstimate: nextEffectEstimate,
        paperId: existing.paperId ?? null,
      },
      existingRecords,
      linkedPaper,
    )

    const updated = this.#repo.updateEvidence({
      workspaceId: actor.workspaceId,
      evidenceId,
      claim: nextClaim,
      population: nextPopulation,
      intervention: nextIntervention,
      comparator: nextComparator,
      outcome: nextOutcome,
      studyDesign: input.studyDesign ?? existing.studyDesign,
      effectEstimate: nextEffectEstimate,
      confidenceInterval: input.confidenceInterval !== undefined
        ? input.confidenceInterval
        : (existing.confidenceInterval ?? null),
      limitations: input.limitations ?? existing.limitations,
      sourceLocator: input.sourceLocator ?? existing.sourceLocator,
      sourceQuote: input.sourceQuote !== undefined ? input.sourceQuote : (existing.sourceQuote ?? null),
      reviewStatus: nextReviewStatus,
      reviewedByActorId: nextReviewedBy,
      contradictionFlags,
    })

    if (!updated) {
      throw new ResearchError('EVIDENCE_NOT_FOUND', `证据记录 ${evidenceId} 不存在。`, 404)
    }
    return updated
  }

  exportOfflineKnowledgeCandidateDraft(
    actor: ResearchActorContext,
    evidenceId: string,
  ): OfflineKnowledgeCandidateDraft {
    const evidence = this.#repo.getEvidence(actor.workspaceId, evidenceId)
    if (!evidence) {
      throw new ResearchError('EVIDENCE_NOT_FOUND', `证据记录 ${evidenceId} 不存在。`, 404)
    }
    const paper = evidence.paperId
      ? this.#repo.getPaper(actor.workspaceId, evidence.paperId)
      : null
    return buildOfflineKnowledgeCandidateDraft(evidence, paper)
  }

  // --- LLM Wiki ---

  listWikiPages(
    actor: ResearchActorContext,
    query?: string,
  ): {
    readonly pages: readonly LlmWikiPage[]
    readonly hits?: readonly LlmWikiSearchHit[] | undefined
  } {
    const pages = this.#repo.listWikiPages(actor.workspaceId)
    const trimmed = query?.trim() ?? ''
    if (trimmed.length === 0) {
      return { pages }
    }
    const hits = rankWikiPages(pages, trimmed)
    return {
      pages: hits.map(h => h.page),
      hits,
    }
  }

  getWikiPage(actor: ResearchActorContext, slug: string): LlmWikiPage {
    const page = this.#repo.getWikiPageBySlug(actor.workspaceId, slug)
    if (!page) {
      throw new ResearchError('WIKI_PAGE_NOT_FOUND', `LLM Wiki 页面 ${slug} 不存在。`, 404)
    }
    return page
  }

  upsertWikiPage(
    actor: ResearchActorContext,
    slug: string,
    input: UpsertLlmWikiPageRequest,
  ): LlmWikiPage {
    assertResearchMutationRole(actor)
    const normalizedSlug = slug.trim().toLowerCase() || slugifyWikiTitle(input.title)
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalizedSlug)) {
      throw new ResearchError('INVALID_WIKI_SLUG', 'Wiki slug 仅支持小写字母、数字与连字符。', 400)
    }
    return this.#repo.upsertWikiPage({
      workspaceId: actor.workspaceId,
      actorId: actor.actorId,
      slug: normalizedSlug,
      title: input.title,
      summary: input.summary,
      markdownBody: input.markdownBody,
      tags: input.tags,
      sourcePaperIds: input.sourcePaperIds,
      evidenceRecordIds: input.evidenceRecordIds,
    })
  }

  deleteWikiPage(actor: ResearchActorContext, slug: string): { readonly deleted: true; readonly slug: string } {
    assertResearchMutationRole(actor)
    const ok = this.#repo.deleteWikiPage(actor.workspaceId, slug)
    if (!ok) {
      throw new ResearchError('WIKI_PAGE_NOT_FOUND', `LLM Wiki 页面 ${slug} 不存在。`, 404)
    }
    return { deleted: true, slug }
  }

  // --- Phase 2: Research Studio, Research Bundles & Independent Verifier ---

  listProjects(actor: ResearchActorContext): ResearchProject[] {
    return this.#studio.listProjects(actor)
  }

  getProjectDetail(actor: ResearchActorContext, projectId: string): ResearchProjectDetailView {
    return this.#studio.getProjectDetail(actor, projectId)
  }

  createProject(actor: ResearchActorContext, input: CreateResearchProjectRequest): ResearchProject {
    return this.#studio.createProject(actor, input)
  }

  updateProject(
    actor: ResearchActorContext,
    projectId: string,
    patch: UpdateResearchProjectRequest,
  ): ResearchProject {
    return this.#studio.updateProject(actor, projectId, patch)
  }

  deleteProject(
    actor: ResearchActorContext,
    projectId: string,
  ): {
    readonly deleted: true
    readonly projectId: string
    readonly clinicalFirewallNotice: typeof RESEARCH_CLINICAL_FIREWALL_NOTICE
  } {
    return this.#studio.deleteProject(actor, projectId)
  }

  evaluateProtocolFeasibility(
    actor: ResearchActorContext,
    protocol: StudyProtocol,
  ): Promise<StudyFeasibilityReport> {
    return this.#studio.evaluateProtocolFeasibility(actor, protocol)
  }

  checkProjectFeasibility(
    actor: ResearchActorContext,
    projectId: string,
    input?: CheckStudyFeasibilityRequest,
  ): Promise<StudyFeasibilityReport> {
    return this.#studio.checkProjectFeasibility(actor, projectId, input)
  }

  listExperiments(actor: ResearchActorContext, projectId: string): ResearchExperiment[] {
    return this.#studio.listExperiments(actor, projectId)
  }

  getExperiment(actor: ResearchActorContext, experimentId: string): ResearchExperiment {
    return this.#studio.getExperiment(actor, experimentId)
  }

  createExperiment(
    actor: ResearchActorContext,
    projectId: string,
    input: CreateResearchExperimentRequest,
  ): ResearchExperiment {
    return this.#studio.createExperiment(actor, projectId, input)
  }

  verifyAndBundleExperiment(
    actor: ResearchActorContext,
    experimentId: string,
    input?: VerifyAndBundleExperimentRequest,
  ): Promise<VerifyAndBundleExperimentResponse> {
    return this.#studio.verifyAndBundleExperiment(actor, experimentId, input)
  }

  getExperimentBundle(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchBundleArchiveResponse> {
    return this.#studio.getExperimentBundle(actor, experimentId)
  }

  handoffAppDraft(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchAppDraftHandoffResponse> {
    return this.#studio.handoffAppDraft(actor, experimentId)
  }

  handoffOpenArtifact(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchOpenArtifactHandoffResponse> {
    return this.#studio.handoffOpenArtifact(actor, experimentId)
  }

  listModels(
    actor: ResearchActorContext,
    filter?: ListResearchModelsFilter,
  ): ResearchModelRegistryEntry[] {
    return this.#studio.listModels(actor, filter)
  }

  registerModel(
    actor: ResearchActorContext,
    input: RegisterResearchModelRequest,
  ): ResearchModelRegistryEntry {
    return this.#studio.registerModel(actor, input)
  }

  async close(): Promise<void> {
    // No long-lived external pool to close
  }
}
