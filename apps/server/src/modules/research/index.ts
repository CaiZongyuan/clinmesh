export {
  createResearchModule,
  RESEARCH_MODULE_METADATA,
  type CreateResearchModuleOptions,
} from './module.ts'
export {
  RESEARCH_PORT,
  type ListEvidenceFilter,
  type ListResearchModelsFilter,
  type ListResearchPapersFilter,
  type ResearchActorContext,
  type ResearchGuidelineReadPort,
  type ResearchPort,
  type ResearchProjectDetailView,
  type ResearchSecretsPort,
  type ResearchSecretsUpdate,
  type UnifiedResearchSearchOptions,
} from './ports.ts'
export {
  DefaultIsolatedMethodologyReviewer,
  IndependentVerifierService,
  type IndependentVerifierServiceOptions,
  type IsolatedResearchReviewInput,
  type IsolatedResearchReviewOutput,
  type IsolatedResearchReviewerLlmPort,
} from './application/independent-verifier-service.ts'
export {
  computeCanonicalBundleSha256,
  deriveBundleClassificationAndNature,
  ResearchBundleService,
  type ExpectedBundleArchiveIdentity,
  type ResearchBundleServiceOptions,
} from './application/research-bundle-service.ts'
export {
  ResearchError,
  ResearchIntelligenceService,
  type ResearchErrorStatus,
  type ResearchIntelligenceServiceOptions,
} from './application/research-intelligence-service.ts'
export {
  ResearchRadarService,
  type ResearchRadarServiceOptions,
} from './application/research-radar-service.ts'
export {
  parseCsvTextToRows,
  ResearchStudioService,
  type ResearchStudioServiceOptions,
} from './application/research-studio-service.ts'
export {
  StudyFeasibilityService,
  type StudyFeasibilityServiceOptions,
} from './application/study-feasibility-service.ts'
export {
  buildOfflineKnowledgeCandidateDraft,
  detectEvidenceContradictions,
  verifyEvidenceLocator,
  type EvidenceLocatorCheckResult,
} from './domain/evidence-firewall.ts'
export {
  buildDeterministicIsolatedMethodologyReview,
  canonicalJsonStringify,
  evaluateLayer1DeterministicGates,
  inspectScriptForSurveyWeightUsage,
  normalizeMetricsForReproducibilityHash,
  requiresSurveyWeightGate,
  scanPythonSource,
  stripPythonLineComments,
  type Layer1DeterministicVerificationResult,
  type Layer1DeterministicVerifierInput,
  type LockedDatasetPolicyContext,
  type ScannedPythonSource,
  type SurveyWeightScriptInspection,
} from './domain/independent-verifier.ts'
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
  buildPlaybookCNhanesProtocol,
  DEFAULT_RESEARCH_PYPROJECT_TOML,
  DEFAULT_RESEARCH_UV_LOCK,
  PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
  PLAYBOOK_C_NHANES_PYPROJECT_TOML,
  PLAYBOOK_C_NHANES_UV_LOCK,
} from './domain/playbook-templates.ts'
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
export { registerResearchRadarRoutes } from './http/radar-routes.ts'
export { registerResearchStudioRoutes } from './http/studio-routes.ts'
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
  computeMetricsReproducibilityHash,
  executeLockedResearchScriptTwice,
  validateResearchUvProjectConfig,
  type LocalPythonExecutionResult,
} from './infra/local-python-runner.ts'
export { readParquetBytesToRows } from './infra/parquet-row-reader.ts'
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
export { ResearchStudioRepository } from './infra/research-studio-repository.ts'
