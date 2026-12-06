import { z } from 'zod'

export const RESEARCH_CLINICAL_FIREWALL_NOTICE = 'exploratory-research-only' as const

export const researchClinicalFirewallNoticeSchema = z.literal(RESEARCH_CLINICAL_FIREWALL_NOTICE)
export type ResearchClinicalFirewallNotice = z.infer<typeof researchClinicalFirewallNoticeSchema>

export const ACADEMIC_API_SOURCE_KINDS = [
  'pubmed',
  'europe-pmc',
  'openalex',
  'clinicaltrials',
  'preprints',
  'zotero-local',
] as const

export const academicApiSourceKindSchema = z.enum(ACADEMIC_API_SOURCE_KINDS)
export type AcademicApiSourceKind = z.infer<typeof academicApiSourceKindSchema>

export const RESEARCH_SOURCE_KINDS = [
  ...ACADEMIC_API_SOURCE_KINDS,
  'web-firecrawl',
  'manual',
] as const

export const researchSourceKindSchema = z.enum(RESEARCH_SOURCE_KINDS)
export type ResearchSourceKind = z.infer<typeof researchSourceKindSchema>

export const RESEARCH_READING_STATUSES = ['unread', 'starred', 'read', 'ignored'] as const
export const researchReadingStatusSchema = z.enum(RESEARCH_READING_STATUSES)
export type ResearchReadingStatus = z.infer<typeof researchReadingStatusSchema>

export const RESEARCH_RETRACTION_STATUSES = ['active', 'corrected', 'retracted'] as const
export const researchRetractionStatusSchema = z.enum(RESEARCH_RETRACTION_STATUSES)
export type ResearchRetractionStatus = z.infer<typeof researchRetractionStatusSchema>

export const RESEARCH_EVIDENCE_REVIEW_STATUSES = ['draft', 'reviewed', 'rejected'] as const
export const researchEvidenceReviewStatusSchema = z.enum(RESEARCH_EVIDENCE_REVIEW_STATUSES)
export type ResearchEvidenceReviewStatus = z.infer<typeof researchEvidenceReviewStatusSchema>

export const RESEARCH_STUDY_DESIGNS = [
  'rct',
  'systematic-review',
  'meta-analysis',
  'cohort',
  'case-control',
  'cross-sectional',
  'case-series',
  'clinical-trial-protocol',
  'guideline',
  'preprint',
  'other',
] as const
export const researchStudyDesignSchema = z.enum(RESEARCH_STUDY_DESIGNS)
export type ResearchStudyDesign = z.infer<typeof researchStudyDesignSchema>

export const RESEARCH_REFRESH_POLICIES = ['manual', 'daily', 'weekly'] as const
export const researchRefreshPolicySchema = z.enum(RESEARCH_REFRESH_POLICIES)
export type ResearchRefreshPolicy = z.infer<typeof researchRefreshPolicySchema>

const nonEmptyShortText = z.string().trim().min(1).max(256)
const optionalShortText = z.string().trim().min(1).max(256).nullable().optional()
const optionalMediumText = z.string().trim().max(2_000).nullable().optional()

export const pubmedConnectorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  email: z.string().trim().email().optional(),
  hasApiKey: z.boolean().default(false),
}).strict()

export const europePmcConnectorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  preferFullTextXml: z.boolean().default(true),
}).strict()

export const openAlexConnectorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  mailto: z.string().trim().email().optional(),
}).strict()

export const clinicalTrialsConnectorConfigSchema = z.object({
  enabled: z.boolean().default(true),
}).strict()

export const preprintsConnectorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  includeArxiv: z.boolean().default(true),
  includeBiorxiv: z.boolean().default(true),
  includeMedrxiv: z.boolean().default(true),
}).strict()

export const zoteroLocalConnectorConfigSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().trim().url().default('http://127.0.0.1:23119'),
}).strict()

export const firecrawlConnectorConfigSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().trim().url().optional(),
  allowedDomains: z.array(z.string().trim().min(1).max(255)).max(100).default([]),
  hasApiKey: z.boolean().default(false),
}).strict()

/**
 * Public workspace research connector configuration.
 * Raw API secrets are NEVER persisted in SQLite or returned in API responses;
 * only redacted boolean presence flags (`hasApiKey`) are exposed.
 */
export const researchSourceConfigSchema = z.object({
  pubmed: pubmedConnectorConfigSchema,
  europePmc: europePmcConnectorConfigSchema,
  openalex: openAlexConnectorConfigSchema,
  clinicalTrials: clinicalTrialsConnectorConfigSchema,
  preprints: preprintsConnectorConfigSchema,
  zoteroLocal: zoteroLocalConnectorConfigSchema,
  firecrawl: firecrawlConnectorConfigSchema,
  guidelineCorpusAvailable: z.boolean().default(false),
  guidelineSourceCount: z.number().int().nonnegative().default(0),
  updatedAt: z.string().optional(),
}).strict()
export type ResearchSourceConfig = z.infer<typeof researchSourceConfigSchema>

export const updateResearchSourceConfigRequestSchema = z.object({
  pubmed: z.object({
    enabled: z.boolean().optional(),
    email: z.string().trim().email().nullable().optional(),
    /** Write-only NCBI E-utilities API key; stored in protected local secret file, never in SQLite or returned in responses. Pass null to clear. */
    apiKey: z.string().trim().min(1).max(512).nullable().optional(),
  }).strict().optional(),
  europePmc: z.object({
    enabled: z.boolean().optional(),
    preferFullTextXml: z.boolean().optional(),
  }).strict().optional(),
  openalex: z.object({
    enabled: z.boolean().optional(),
    mailto: z.string().trim().email().nullable().optional(),
  }).strict().optional(),
  clinicalTrials: z.object({
    enabled: z.boolean().optional(),
  }).strict().optional(),
  preprints: z.object({
    enabled: z.boolean().optional(),
    includeArxiv: z.boolean().optional(),
    includeBiorxiv: z.boolean().optional(),
    includeMedrxiv: z.boolean().optional(),
  }).strict().optional(),
  zoteroLocal: z.object({
    enabled: z.boolean().optional(),
    baseUrl: z.string().trim().url().optional(),
  }).strict().optional(),
  firecrawl: z.object({
    enabled: z.boolean().optional(),
    baseUrl: z.string().trim().url().nullable().optional(),
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    /** Write-only Firecrawl API key; stored in protected local secret file, never in SQLite or returned in responses. Pass null to clear. */
    apiKey: z.string().trim().min(1).max(512).nullable().optional(),
  }).strict().optional(),
}).strict()
export type UpdateResearchSourceConfigRequest = z.infer<typeof updateResearchSourceConfigRequestSchema>

export const researchPaperSectionSchema = z.object({
  heading: z.string().trim().min(1).max(256),
  text: z.string().trim().min(1).max(32_000),
  locator: z.string().trim().min(1).max(256),
}).strict()
export type ResearchPaperSection = z.infer<typeof researchPaperSectionSchema>

export const researchPaperSchema = z.object({
  id: nonEmptyShortText,
  workspaceId: nonEmptyShortText,
  pmid: optionalShortText,
  doi: optionalShortText,
  pmcid: optionalShortText,
  arxivId: optionalShortText,
  nctId: optionalShortText,
  sourceKind: researchSourceKindSchema,
  title: z.string().trim().min(1).max(1_000),
  abstract: z.string().max(32_000),
  authors: z.array(z.string().trim().min(1).max(256)).max(100),
  journal: optionalShortText,
  publishedDate: z.string().trim().max(64).nullable().optional(),
  url: z.string().trim().url().nullable().optional(),
  versionLabel: optionalShortText,
  isPreprint: z.boolean(),
  retractionStatus: researchRetractionStatusSchema,
  citationCount: z.number().int().nonnegative().nullable().optional(),
  fullTextLicense: optionalShortText,
  fullTextAvailable: z.boolean(),
  fullTextSections: z.array(researchPaperSectionSchema).max(64).default([]),
  readingStatus: researchReadingStatusSchema,
  feedbackNotes: optionalMediumText,
  topicIds: z.array(nonEmptyShortText).max(64).default([]),
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
}).strict()
export type ResearchPaper = z.infer<typeof researchPaperSchema>

export const externalPaperCandidateSchema = z.object({
  pmid: optionalShortText,
  doi: optionalShortText,
  pmcid: optionalShortText,
  arxivId: optionalShortText,
  nctId: optionalShortText,
  sourceKind: researchSourceKindSchema,
  title: z.string().trim().min(1).max(1_000),
  abstract: z.string().max(32_000),
  authors: z.array(z.string().trim().min(1).max(256)).max(100),
  journal: optionalShortText,
  publishedDate: z.string().trim().max(64).nullable().optional(),
  url: z.string().trim().url().nullable().optional(),
  versionLabel: optionalShortText,
  isPreprint: z.boolean(),
  retractionStatus: researchRetractionStatusSchema,
  citationCount: z.number().int().nonnegative().nullable().optional(),
  fullTextLicense: optionalShortText,
  fullTextAvailable: z.boolean(),
  fullTextSections: z.array(researchPaperSectionSchema).max(64).default([]),
  alreadySaved: z.boolean().default(false),
  savedPaperId: optionalShortText,
}).strict()
export type ExternalPaperCandidate = z.infer<typeof externalPaperCandidateSchema>

export const saveResearchPaperRequestSchema = z.object({
  topicId: nonEmptyShortText.optional(),
  readingStatus: researchReadingStatusSchema.optional(),
  feedbackNotes: z.string().trim().max(2_000).optional(),
  paper: externalPaperCandidateSchema.omit({ alreadySaved: true, savedPaperId: true }),
}).strict()
export type SaveResearchPaperRequest = z.infer<typeof saveResearchPaperRequestSchema>

export const updatePaperStatusRequestSchema = z.object({
  readingStatus: researchReadingStatusSchema,
  feedbackNotes: z.string().trim().max(2_000).nullable().optional(),
  topicId: nonEmptyShortText.optional(),
}).strict()
export type UpdatePaperStatusRequest = z.infer<typeof updatePaperStatusRequestSchema>

export const researchTopicSchema = z.object({
  id: nonEmptyShortText,
  workspaceId: nonEmptyShortText,
  ownerId: nonEmptyShortText,
  title: z.string().trim().min(1).max(256),
  description: z.string().max(2_000),
  queries: z.array(z.string().trim().min(1).max(512)).min(1).max(20),
  preferredJournals: z.array(z.string().trim().min(1).max(256)).max(30),
  meshTerms: z.array(z.string().trim().min(1).max(256)).max(40),
  relatedDatasetIds: z.array(nonEmptyShortText).max(30),
  enabledSources: z.array(academicApiSourceKindSchema).min(1).max(10),
  refreshPolicy: researchRefreshPolicySchema,
  lastSyncedAt: z.string().nullable(),
  paperCount: z.number().int().nonnegative().default(0),
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
}).strict()
export type ResearchTopic = z.infer<typeof researchTopicSchema>

export const createResearchTopicRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(2_000).default(''),
  queries: z.array(z.string().trim().min(1).max(512)).min(1).max(20),
  preferredJournals: z.array(z.string().trim().min(1).max(256)).max(30).default([]),
  meshTerms: z.array(z.string().trim().min(1).max(256)).max(40).default([]),
  relatedDatasetIds: z.array(nonEmptyShortText).max(30).default([]),
  enabledSources: z.array(academicApiSourceKindSchema).min(1).max(10).default(['pubmed', 'europe-pmc', 'openalex', 'clinicaltrials']),
  refreshPolicy: researchRefreshPolicySchema.default('manual'),
}).strict()
export type CreateResearchTopicRequest = z.infer<typeof createResearchTopicRequestSchema>

export const updateResearchTopicRequestSchema = z.object({
  title: z.string().trim().min(1).max(256).optional(),
  description: z.string().trim().max(2_000).optional(),
  queries: z.array(z.string().trim().min(1).max(512)).min(1).max(20).optional(),
  preferredJournals: z.array(z.string().trim().min(1).max(256)).max(30).optional(),
  meshTerms: z.array(z.string().trim().min(1).max(256)).max(40).optional(),
  relatedDatasetIds: z.array(nonEmptyShortText).max(30).optional(),
  enabledSources: z.array(academicApiSourceKindSchema).min(1).max(10).optional(),
  refreshPolicy: researchRefreshPolicySchema.optional(),
}).strict()
export type UpdateResearchTopicRequest = z.infer<typeof updateResearchTopicRequestSchema>

export const researchConnectorStatusSchema = z.object({
  source: z.string().trim().min(1).max(64),
  status: z.enum(['ok', 'skipped', 'error']),
  count: z.number().int().nonnegative(),
  message: z.string().max(1_000).optional(),
}).strict()
export type ResearchConnectorStatus = z.infer<typeof researchConnectorStatusSchema>

export const syncResearchTopicResponseSchema = z.object({
  topic: researchTopicSchema,
  insertedCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
  deduplicatedCount: z.number().int().nonnegative(),
  papers: z.array(researchPaperSchema),
  sourceStatuses: z.array(researchConnectorStatusSchema),
  syncedAt: z.string().trim().min(1),
}).strict()
export type SyncResearchTopicResponse = z.infer<typeof syncResearchTopicResponseSchema>

export const evidenceRecordSchema = z.object({
  id: nonEmptyShortText,
  workspaceId: nonEmptyShortText,
  paperId: optionalShortText,
  guidelineId: optionalShortText,
  claim: z.string().trim().min(1).max(4_000),
  population: z.string().trim().max(1_000).nullable().optional(),
  intervention: z.string().trim().max(1_000).nullable().optional(),
  comparator: z.string().trim().max(1_000).nullable().optional(),
  outcome: z.string().trim().max(1_000).nullable().optional(),
  studyDesign: researchStudyDesignSchema,
  effectEstimate: z.string().trim().max(512).nullable().optional(),
  confidenceInterval: z.string().trim().max(256).nullable().optional(),
  limitations: z.string().max(4_000),
  sourceLocator: z.string().trim().min(1).max(512),
  sourceQuote: z.string().trim().max(4_000).nullable().optional(),
  reviewStatus: researchEvidenceReviewStatusSchema,
  contradictionFlags: z.array(z.string().trim().min(1).max(512)).max(32).default([]),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  createdByActorId: nonEmptyShortText,
  reviewedByActorId: optionalShortText,
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
}).strict()
export type EvidenceRecord = z.infer<typeof evidenceRecordSchema>

export const createEvidenceRecordRequestSchema = z.object({
  paperId: nonEmptyShortText.nullable().optional(),
  guidelineId: nonEmptyShortText.nullable().optional(),
  claim: z.string().trim().min(1).max(4_000),
  population: z.string().trim().max(1_000).nullable().optional(),
  intervention: z.string().trim().max(1_000).nullable().optional(),
  comparator: z.string().trim().max(1_000).nullable().optional(),
  outcome: z.string().trim().max(1_000).nullable().optional(),
  studyDesign: researchStudyDesignSchema.default('other'),
  effectEstimate: z.string().trim().max(512).nullable().optional(),
  confidenceInterval: z.string().trim().max(256).nullable().optional(),
  limitations: z.string().trim().max(4_000).default(''),
  sourceLocator: z.string().trim().min(1).max(512),
  sourceQuote: z.string().trim().max(4_000).nullable().optional(),
}).strict()
export type CreateEvidenceRecordRequest = z.infer<typeof createEvidenceRecordRequestSchema>

export const updateEvidenceRecordRequestSchema = z.object({
  claim: z.string().trim().min(1).max(4_000).optional(),
  population: z.string().trim().max(1_000).nullable().optional(),
  intervention: z.string().trim().max(1_000).nullable().optional(),
  comparator: z.string().trim().max(1_000).nullable().optional(),
  outcome: z.string().trim().max(1_000).nullable().optional(),
  studyDesign: researchStudyDesignSchema.optional(),
  effectEstimate: z.string().trim().max(512).nullable().optional(),
  confidenceInterval: z.string().trim().max(256).nullable().optional(),
  limitations: z.string().trim().max(4_000).optional(),
  sourceLocator: z.string().trim().min(1).max(512).optional(),
  sourceQuote: z.string().trim().max(4_000).nullable().optional(),
  reviewStatus: researchEvidenceReviewStatusSchema.optional(),
}).strict()
export type UpdateEvidenceRecordRequest = z.infer<typeof updateEvidenceRecordRequestSchema>

/**
 * Read-only offline export payload to hand off a researched Evidence Record
 * for manual clinician review in the offline Knowledge Pipeline.
 * Never mutates clinical knowledge claims or disease packs directly.
 */
export const offlineKnowledgeCandidateDraftSchema = z.object({
  schemaVersion: z.literal('clinmesh.offline-knowledge-candidate-draft.v1'),
  exportedAt: z.string().trim().min(1),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  firewallEnforcement: z.object({
    firewallMode: z.literal('offline-export-only'),
    autoClinicalActivationAllowed: z.literal(false),
    requiresOfflineDoctorSignoff: z.literal(true),
    requiresActivationGateExam: z.literal(true),
  }).strict(),
  evidence: evidenceRecordSchema,
  sourcePaperSummary: z.object({
    paperId: nonEmptyShortText,
    title: z.string().trim().min(1).max(1_000),
    pmid: optionalShortText,
    doi: optionalShortText,
    pmcid: optionalShortText,
    isPreprint: z.boolean(),
    retractionStatus: researchRetractionStatusSchema,
  }).strict().nullable(),
  locatorCheck: z.object({
    verified: z.boolean(),
    warnings: z.array(z.string()),
  }).strict(),
}).strict()
export type OfflineKnowledgeCandidateDraft = z.infer<typeof offlineKnowledgeCandidateDraftSchema>

export const llmWikiPageSchema = z.object({
  id: nonEmptyShortText,
  workspaceId: nonEmptyShortText,
  slug: z.string().trim().min(1).max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().trim().min(1).max(256),
  summary: z.string().max(2_000),
  markdownBody: z.string().max(128_000),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  sourcePaperIds: z.array(nonEmptyShortText).max(100).default([]),
  evidenceRecordIds: z.array(nonEmptyShortText).max(100).default([]),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  updatedByActorId: nonEmptyShortText,
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
  version: z.number().int().positive(),
}).strict()
export type LlmWikiPage = z.infer<typeof llmWikiPageSchema>

export const upsertLlmWikiPageRequestSchema = z.object({
  slug: z.string().trim().min(1).max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
  title: z.string().trim().min(1).max(256),
  summary: z.string().trim().max(2_000).default(''),
  markdownBody: z.string().max(128_000),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  sourcePaperIds: z.array(nonEmptyShortText).max(100).default([]),
  evidenceRecordIds: z.array(nonEmptyShortText).max(100).default([]),
}).strict()
export type UpsertLlmWikiPageRequest = z.infer<typeof upsertLlmWikiPageRequestSchema>

export const llmWikiSearchHitSchema = z.object({
  page: llmWikiPageSchema,
  score: z.number(),
  snippet: z.string(),
}).strict()
export type LlmWikiSearchHit = z.infer<typeof llmWikiSearchHitSchema>

export const guidelineSearchItemSchema = z.object({
  id: nonEmptyShortText,
  title: z.string().trim().min(1).max(2_000),
  publisher: z.string().trim().min(1).max(2_000),
  documentType: z.string().trim().min(1).max(128),
  version: nonEmptyShortText,
  publishedAt: z.string().trim().max(64).optional(),
  effectiveAt: z.string().trim().max(64).optional(),
  url: z.string().trim().url(),
  locator: z.string().trim().min(1).max(2_000),
  scope: z.string().trim().min(1).max(2_000),
  text: z.string().min(1).max(12_000),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  isOfflineGuideline: z.literal(true),
}).strict()
export type GuidelineSearchItem = z.infer<typeof guidelineSearchItemSchema>

export const unifiedResearchSearchResultSchema = z.object({
  query: z.string(),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  externalPapers: z.array(externalPaperCandidateSchema),
  savedPapers: z.array(researchPaperSchema),
  guidelines: z.array(guidelineSearchItemSchema),
  guidelineCorpusAvailable: z.boolean(),
  guidelineSourceCount: z.number().int().nonnegative(),
  sourceStatuses: z.array(researchConnectorStatusSchema),
  totals: z.object({
    externalPapers: z.number().int().nonnegative(),
    savedPapers: z.number().int().nonnegative(),
    guidelines: z.number().int().nonnegative(),
  }).strict(),
}).strict()
export type UnifiedResearchSearchResult = z.infer<typeof unifiedResearchSearchResultSchema>

export const acquireWebRequestSchema = z.object({
  url: z.string().trim().url(),
  topicId: nonEmptyShortText.optional(),
  saveAsPaper: z.boolean().default(false),
  titleOverride: z.string().trim().min(1).max(512).optional(),
}).strict()
export type AcquireWebRequest = z.infer<typeof acquireWebRequestSchema>

export const acquireWebResponseSchema = z.object({
  url: z.string().trim().url(),
  title: z.string().trim().min(1).max(1_000),
  markdown: z.string(),
  domain: z.string().trim().min(1),
  licenseNotice: z.string().max(512).nullable().optional(),
  sections: z.array(researchPaperSectionSchema),
  savedPaper: researchPaperSchema.nullable(),
  adapter: z.literal('firecrawl-http'),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type AcquireWebResponse = z.infer<typeof acquireWebResponseSchema>

export const listResearchTopicsResponseSchema = z.object({
  topics: z.array(researchTopicSchema),
}).strict()

export const listResearchPapersResponseSchema = z.object({
  papers: z.array(researchPaperSchema),
}).strict()

export const listEvidenceRecordsResponseSchema = z.object({
  evidence: z.array(evidenceRecordSchema),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()

export const listLlmWikiResponseSchema = z.object({
  pages: z.array(llmWikiPageSchema),
  hits: z.array(llmWikiSearchHitSchema).optional(),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
