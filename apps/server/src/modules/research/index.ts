export {
  createResearchModule,
  RESEARCH_MODULE_METADATA,
  type CreateResearchModuleOptions,
} from './module.ts'
export {
  RESEARCH_PORT,
  type ListEvidenceFilter,
  type ListResearchPapersFilter,
  type ResearchActorContext,
  type ResearchGuidelineReadPort,
  type ResearchPort,
  type ResearchSecretsPort,
  type ResearchSecretsUpdate,
  type UnifiedResearchSearchOptions,
} from './ports.ts'
export {
  ResearchError,
  ResearchIntelligenceService,
  type ResearchErrorStatus,
  type ResearchIntelligenceServiceOptions,
} from './application/research-intelligence-service.ts'
export {
  buildOfflineKnowledgeCandidateDraft,
  detectEvidenceContradictions,
  verifyEvidenceLocator,
  type EvidenceLocatorCheckResult,
} from './domain/evidence-firewall.ts'
export {
  computePaperCanonicalKey,
  deduplicateExternalCandidates,
  mergePaperMetadata,
  normalizeArxivId,
  normalizeDoi,
  normalizeNctId,
  normalizePmcid,
  normalizePmid,
  resolveRetractionStatus,
} from './domain/paper-dedup.ts'
export {
  hostnameMatchesAllowedDomains,
  isLoopbackHost,
  isOfficialOrLoopbackFirecrawlUrl,
  isPrivateOrReservedIp,
  normalizeDomainPattern,
  validateFirecrawlBaseUrl,
  validateFirecrawlTargetUrl,
  validateZoteroLocalBaseUrl,
  type UrlGuardResult,
} from './domain/source-url-guard.ts'
export {
  buildWikiSearchText,
  rankWikiPages,
  slugifyWikiTitle,
  tokenizeWikiQuery,
} from './domain/wiki-search.ts'
export { createResearchRouter } from './http/routes.ts'
export { ClinicalTrialsConnector } from './infra/connectors/clinicaltrials-connector.ts'
export {
  EuropePmcConnector,
  parseJatsFullTextXml,
} from './infra/connectors/europe-pmc-connector.ts'
export {
  OpenAlexConnector,
  reconstructOpenAlexAbstract,
} from './infra/connectors/openalex-connector.ts'
export { PreprintConnector } from './infra/connectors/preprint-connector.ts'
export { PubMedConnector } from './infra/connectors/pubmed-connector.ts'
export type {
  ConnectorPaperCandidate,
  ConnectorSearchContext,
  ConnectorSearchOutcome,
  FetchLike,
  LiteratureConnector,
} from './infra/connectors/types.ts'
export { ZoteroLocalConnector } from './infra/connectors/zotero-local-connector.ts'
export { createEnvResearchSecretsPort } from './infra/env-secrets-port.ts'
export {
  createLocalResearchSecretsPort,
  type CreateLocalResearchSecretsPortOptions,
} from './infra/local-file-secrets-port.ts'
export {
  FirecrawlAdapterError,
  FirecrawlHttpAdapter,
  splitMarkdownIntoSections,
  type DnsLookupLike,
  type DnsResolvedAddress,
  type FirecrawlErrorCode,
  type FirecrawlErrorStatus,
  type FirecrawlScrapeResult,
} from './infra/firecrawl-adapter.ts'
export {
  defaultPersistedSourceConfig,
  hydratePublicSourceConfig,
  ResearchRepository,
  type PersistedNonSecretSourceConfig,
} from './infra/research-repository.ts'
