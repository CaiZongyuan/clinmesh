import { z } from 'zod'
import type { PolicyEnforcementMode } from './data-policy.ts'

export const CONTENT_RIGHTS_PERMISSION_VALUES = ['allowed', 'denied', 'unknown'] as const
export const contentRightsPermissionSchema = z.enum(CONTENT_RIGHTS_PERMISSION_VALUES)
export type ContentRightsPermission = z.infer<typeof contentRightsPermissionSchema>

export const contentRightsSchema = z.object({
  license: z.string().trim().min(1).max(256).default('unknown'),
  licenseUrl: z.string().trim().url().optional(),
  rightsHolder: z.string().trim().min(1).max(256).optional(),
  attribution: z.string().trim().min(1).max(512).optional(),
  jurisdiction: z.string().trim().min(1).max(128).default('Global'),
  checkedAt: z.string().trim().min(1).max(64).optional(),
  evidenceUrl: z.string().trim().url().optional(),
  permissions: z.object({
    metadataIndex: contentRightsPermissionSchema.default('allowed'),
    fullTextStorage: contentRightsPermissionSchema.default('unknown'),
    commercialUse: contentRightsPermissionSchema.default('unknown'),
    aiInference: contentRightsPermissionSchema.default('unknown'),
    modelTraining: contentRightsPermissionSchema.default('denied'),
    translation: contentRightsPermissionSchema.default('unknown'),
    redistribution: contentRightsPermissionSchema.default('denied'),
  }).strict(),
}).strict()

export type ContentRights = z.infer<typeof contentRightsSchema>

export type ContentRightsOperation =
  | 'metadata-index'
  | 'full-text-retain'
  | 'ai-inference'
  | 'commercial-index'
  | 'redistribution'

export interface ContentRightsEvaluationResult {
  readonly allowed: boolean
  readonly decision: 'allow' | 'advisory' | 'deny'
  readonly enforcementMode: PolicyEnforcementMode
  readonly reasonCode:
    | 'CONTENT_RIGHTS_ALLOWED'
    | 'CONTENT_RIGHTS_ADVISORY'
    | 'CONTENT_RIGHTS_BLOCKED'
  readonly warnings: readonly string[]
  readonly message: string
}

export function buildDefaultContentRights(input: {
  readonly license?: string | undefined
  readonly jurisdiction?: string | undefined
  readonly isOpenAccessCcBy?: boolean | undefined
  readonly isCc0?: boolean | undefined
  readonly isNonCommercial?: boolean | undefined
}): ContentRights {
  const jurisdiction = input.jurisdiction ?? 'Global'
  if (input.isCc0) {
    return {
      license: input.license ?? 'CC0-1.0',
      jurisdiction,
      permissions: {
        metadataIndex: 'allowed',
        fullTextStorage: 'allowed',
        commercialUse: 'allowed',
        aiInference: 'allowed',
        modelTraining: 'allowed',
        translation: 'allowed',
        redistribution: 'allowed',
      },
    }
  }
  if (input.isOpenAccessCcBy) {
    return {
      license: input.license ?? 'CC-BY-4.0',
      jurisdiction,
      permissions: {
        metadataIndex: 'allowed',
        fullTextStorage: 'allowed',
        commercialUse: 'allowed',
        aiInference: 'allowed',
        modelTraining: 'unknown',
        translation: 'allowed',
        redistribution: 'allowed',
      },
    }
  }
  if (input.isNonCommercial) {
    return {
      license: input.license ?? 'CC-BY-NC-SA',
      jurisdiction,
      permissions: {
        metadataIndex: 'allowed',
        fullTextStorage: 'denied',
        commercialUse: 'denied',
        aiInference: 'denied',
        modelTraining: 'denied',
        translation: 'unknown',
        redistribution: 'denied',
      },
    }
  }
  return {
    license: input.license ?? 'unknown',
    jurisdiction,
    permissions: {
      metadataIndex: 'allowed',
      fullTextStorage: 'unknown',
      commercialUse: 'unknown',
      aiInference: 'unknown',
      modelTraining: 'denied',
      translation: 'unknown',
      redistribution: 'denied',
    },
  }
}

/**
 * Dual-mode ContentRights evaluator aligned with ClinMesh Policy Gateway:
 * - `advisory` (default local research/simulation): allows read/retain with explicit warnings unless
 *   public redistribution is explicitly denied.
 * - `strict` (commercial product deployment): fail-closed on `unknown` or `denied` full-text/commercial/AI rights.
 */
export function evaluateContentRights(
  rights: ContentRights,
  operation: ContentRightsOperation,
  enforcementMode: PolicyEnforcementMode = 'advisory',
): ContentRightsEvaluationResult {
  const warnings: string[] = []
  const p = rights.permissions

  if (operation === 'metadata-index') {
    if (p.metadataIndex === 'denied') {
      return {
        allowed: false,
        decision: 'deny',
        enforcementMode,
        reasonCode: 'CONTENT_RIGHTS_BLOCKED',
        warnings: [`来源许可（${rights.license}）禁止元数据索引。`],
        message: `Metadata indexing is denied by license "${rights.license}".`,
      }
    }
    return {
      allowed: true,
      decision: 'allow',
      enforcementMode,
      reasonCode: 'CONTENT_RIGHTS_ALLOWED',
      warnings: [],
      message: 'Metadata indexing allowed.',
    }
  }

  if (operation === 'redistribution') {
    if (p.redistribution !== 'allowed') {
      return {
        allowed: false,
        decision: 'deny',
        enforcementMode,
        reasonCode: 'CONTENT_RIGHTS_BLOCKED',
        warnings: [`来源许可（${rights.license}）不允许对外再分发。`],
        message: `Redistribution blocked: redistribution=${p.redistribution} (${rights.license}).`,
      }
    }
    return {
      allowed: true,
      decision: 'allow',
      enforcementMode,
      reasonCode: 'CONTENT_RIGHTS_ALLOWED',
      warnings: [],
      message: 'Redistribution allowed.',
    }
  }

  const needsFullText = operation === 'full-text-retain' || operation === 'commercial-index'
  const needsAi = operation === 'ai-inference' || operation === 'commercial-index'

  if (needsFullText && p.fullTextStorage !== 'allowed') {
    warnings.push(`全文留存权限为 ${p.fullTextStorage}（许可：${rights.license}）`)
  }
  if (p.commercialUse !== 'allowed') {
    warnings.push(`商业使用权限为 ${p.commercialUse}（许可：${rights.license}）`)
  }
  if (needsAi && p.aiInference !== 'allowed') {
    warnings.push(`AI 推理/索引权限为 ${p.aiInference}（许可：${rights.license}）`)
  }

  if (warnings.length === 0) {
    return {
      allowed: true,
      decision: 'allow',
      enforcementMode,
      reasonCode: 'CONTENT_RIGHTS_ALLOWED',
      warnings: [],
      message: `Operation "${operation}" allowed under license "${rights.license}".`,
    }
  }

  if (enforcementMode === 'strict') {
    return {
      allowed: false,
      decision: 'deny',
      enforcementMode,
      reasonCode: 'CONTENT_RIGHTS_BLOCKED',
      warnings,
      message: `Strict mode blocked "${operation}" for license "${rights.license}": ${warnings.join('; ')}`,
    }
  }

  return {
    allowed: true,
    decision: 'advisory',
    enforcementMode,
    reasonCode: 'CONTENT_RIGHTS_ADVISORY',
    warnings,
    message: `Advisory mode permitted "${operation}" with license notices (${rights.license}).`,
  }
}

export const RETRIEVAL_ITEM_KINDS = [
  'paper',
  'guideline',
  'drug-label',
  'clinical-trial',
  'health-topic',
  'wiki',
  'webpage',
  'document',
] as const
export const retrievalItemKindSchema = z.enum(RETRIEVAL_ITEM_KINDS)
export type RetrievalItemKind = z.infer<typeof retrievalItemKindSchema>

export const RETRIEVAL_RETENTION_TIERS = ['reference-only', 'cached', 'retained'] as const
export const retrievalRetentionTierSchema = z.enum(RETRIEVAL_RETENTION_TIERS)
export type RetrievalRetentionTier = z.infer<typeof retrievalRetentionTierSchema>

export const RETRIEVAL_QUERY_MODES = ['fast', 'balanced', 'deep'] as const
export const retrievalQueryModeSchema = z.enum(RETRIEVAL_QUERY_MODES)
export type RetrievalQueryMode = z.infer<typeof retrievalQueryModeSchema>

export const RETRIEVAL_SCENARIOS = ['clinical', 'research', 'subscribe'] as const
export const retrievalScenarioSchema = z.enum(RETRIEVAL_SCENARIOS)
export type RetrievalScenario = z.infer<typeof retrievalScenarioSchema>

export const RETRIEVAL_PROVIDER_IDS = [
  'local-guidelines',
  'local-library',
  'pubmed',
  'europe-pmc',
  'crossref',
  'openalex',
  'rss',
  'unpaywall',
  'mesh',
  'openfda',
  'dailymed',
  'medlineplus',
  'clinicaltrials',
  'preprints',
  'zotero-local',
  'firecrawl',
  'external-tool',
] as const
export const retrievalProviderIdSchema = z.enum(RETRIEVAL_PROVIDER_IDS)
export type RetrievalProviderId = z.infer<typeof retrievalProviderIdSchema>

export const retrievalIdentifiersSchema = z.object({
  doi: z.string().trim().min(1).max(256).optional(),
  pmid: z.string().trim().min(1).max(64).optional(),
  pmcid: z.string().trim().min(1).max(64).optional(),
  arxivId: z.string().trim().min(1).max(128).optional(),
  nctId: z.string().trim().min(1).max(64).optional(),
  issn: z.string().trim().min(1).max(32).optional(),
  setId: z.string().trim().min(1).max(128).optional(),
  guidelineId: z.string().trim().min(1).max(128).optional(),
  externalId: z.string().trim().min(1).max(256).optional(),
}).strict()
export type RetrievalIdentifiers = z.infer<typeof retrievalIdentifiersSchema>

export const retrievalSectionSchema = z.object({
  heading: z.string().trim().min(1).max(256),
  locator: z.string().trim().min(1).max(256),
  text: z.string().max(120_000),
}).strict()
export type RetrievalSection = z.infer<typeof retrievalSectionSchema>

export const retrievalKeyMetricSchema = z.object({
  value: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(96),
}).strict()
export type RetrievalKeyMetric = z.infer<typeof retrievalKeyMetricSchema>

export const retrievalItemSchema = z.object({
  id: z.string().trim().min(1).max(256),
  workspaceId: z.string().trim().min(1).max(128).default('default'),
  kind: retrievalItemKindSchema,
  title: z.string().trim().min(1).max(1_000),
  englishTitle: z.string().trim().max(1_000).optional(),
  abstract: z.string().max(50_000).default(''),
  takeaway: z.string().trim().max(1_000).optional(),
  keyMetrics: z.array(retrievalKeyMetricSchema).max(6).default([]),
  authors: z.array(z.string().trim().min(1).max(256)).max(200).default([]),
  journal: z.string().trim().max(256).optional(),
  publishedAt: z.string().trim().max(64).optional(),
  url: z.string().trim().max(2_048).optional(),
  identifiers: retrievalIdentifiersSchema.default({}),
  canonicalKey: z.string().trim().min(1).max(512),
  providerId: retrievalProviderIdSchema,
  sourceId: z.string().trim().max(256).optional(),
  jurisdiction: z.string().trim().min(1).max(128).default('Global'),
  retention: retrievalRetentionTierSchema.default('reference-only'),
  indexedInFts5: z.boolean().default(false),
  blobSha256: z.string().trim().max(128).optional(),
  fullTextSections: z.array(retrievalSectionSchema).max(200).default([]),
  retractionStatus: z.enum(['active', 'corrected', 'retracted']).default('active'),
  isPreprint: z.boolean().default(false),
  publishedVersionDoi: z.string().trim().max(256).optional(),
  citationCount: z.number().int().nonnegative().optional(),
  rights: contentRightsSchema,
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().trim().min(1).max(64),
  updatedAt: z.string().trim().min(1).max(64),
}).strict()
export type RetrievalItem = z.infer<typeof retrievalItemSchema>

export const retrievalSearchHitSchema = z.object({
  itemId: z.string().trim().min(1).max(256),
  kind: retrievalItemKindSchema,
  title: z.string().trim().min(1).max(1_000),
  snippet: z.string().max(4_000).default(''),
  takeaway: z.string().max(1_000).optional(),
  keyMetrics: z.array(retrievalKeyMetricSchema).max(6).default([]),
  locator: z.string().trim().min(1).max(256),
  providerId: retrievalProviderIdSchema,
  sourceName: z.string().trim().min(1).max(256),
  journal: z.string().trim().max(256).optional(),
  publishedAt: z.string().trim().max(64).optional(),
  url: z.string().trim().max(2_048).optional(),
  jurisdiction: z.string().trim().min(1).max(128),
  retention: retrievalRetentionTierSchema,
  rights: contentRightsSchema,
  retractionStatus: z.enum(['active', 'corrected', 'retracted']).default('active'),
  isPreprint: z.boolean().default(false),
  score: z.number(),
  rank: z.number().int().positive(),
  identifiers: retrievalIdentifiersSchema.default({}),
  retrievedAt: z.string().trim().min(1).max(64),
}).strict()
export type RetrievalSearchHit = z.infer<typeof retrievalSearchHitSchema>

export const retrievalSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(512),
  mode: retrievalQueryModeSchema.default('balanced'),
  scenario: retrievalScenarioSchema.default('research'),
  providers: z.array(retrievalProviderIdSchema).max(16).optional(),
  kinds: z.array(retrievalItemKindSchema).max(8).optional(),
  limit: z.number().int().min(1).max(50).default(15),
  includeMeshExpansion: z.boolean().optional(),
  includeCitations: z.boolean().optional(),
}).strict()
export type RetrievalSearchRequest = z.infer<typeof retrievalSearchRequestSchema>

export const retrievalProviderStatusSchema = z.object({
  providerId: retrievalProviderIdSchema,
  status: z.enum(['ok', 'cached', 'skipped', 'error']),
  count: z.number().int().nonnegative(),
  latencyMs: z.number().nonnegative(),
  message: z.string().max(512).optional(),
}).strict()
export type RetrievalProviderStatus = z.infer<typeof retrievalProviderStatusSchema>

export const retrievalSearchResponseSchema = z.object({
  query: z.string(),
  expandedTerms: z.array(z.string()).default([]),
  mode: retrievalQueryModeSchema,
  scenario: retrievalScenarioSchema,
  hits: z.array(retrievalSearchHitSchema),
  providerStatuses: z.array(retrievalProviderStatusSchema),
  totalLatencyMs: z.number().nonnegative(),
  searchedAt: z.string(),
}).strict()
export type RetrievalSearchResponse = z.infer<typeof retrievalSearchResponseSchema>

export const searchSourceProviderSettingSchema = z.object({
  providerId: retrievalProviderIdSchema,
  nameZh: z.string().trim().min(1).max(128),
  nameEn: z.string().trim().min(1).max(128),
  group: z.enum(['local', 'academic', 'clinical-open', 'subscription', 'external']),
  descriptionZh: z.string().trim().max(512),
  jurisdiction: z.string().trim().min(1).max(128),
  defaultLicense: z.string().trim().min(1).max(128),
  enabled: z.boolean().default(true),
  scenarios: z.object({
    clinical: z.boolean(),
    research: z.boolean(),
    subscribe: z.boolean(),
  }).strict(),
  priority: z.number().int().min(1).max(100).default(50),
  mailto: z.string().trim().email().optional(),
  baseUrl: z.string().trim().url().optional(),
  allowedDomains: z.array(z.string().trim().min(1).max(255)).max(100).default([]),
  hasApiKey: z.boolean().default(false),
  supportsSubscribe: z.boolean().default(false),
  nonCommercialRestricted: z.boolean().default(false),
}).strict()
export type SearchSourceProviderSetting = z.infer<typeof searchSourceProviderSettingSchema>

export const updateSearchSourceProviderRequestSchema = z.object({
  providerId: retrievalProviderIdSchema,
  enabled: z.boolean().optional(),
  scenarios: z.object({
    clinical: z.boolean().optional(),
    research: z.boolean().optional(),
    subscribe: z.boolean().optional(),
  }).strict().optional(),
  priority: z.number().int().min(1).max(100).optional(),
  mailto: z.string().trim().email().nullable().optional(),
  baseUrl: z.string().trim().url().nullable().optional(),
  allowedDomains: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
  apiKey: z.string().trim().min(1).max(512).nullable().optional(),
}).strict()
export type UpdateSearchSourceProviderRequest = z.infer<typeof updateSearchSourceProviderRequestSchema>

// Research Radar 5-concept contracts (Provider -> Source -> Subscription -> Feed Item -> Topic)
export const RETRIEVAL_SOURCE_KINDS = ['journal', 'topic-query', 'rss', 'clinical-feed'] as const
export const retrievalSourceKindSchema = z.enum(RETRIEVAL_SOURCE_KINDS)
export type RetrievalSourceKind = z.infer<typeof retrievalSourceKindSchema>

export const retrievalSourceRecordSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  kind: retrievalSourceKindSchema,
  providerId: retrievalProviderIdSchema,
  name: z.string().trim().min(1).max(256),
  stableKey: z.string().trim().min(1).max(512),
  config: z.record(z.string(), z.unknown()).default({}),
  syncCursor: z.string().max(1_024).nullable().default(null),
  etag: z.string().max(512).nullable().default(null),
  lastModified: z.string().max(128).nullable().default(null),
  lastSuccessWatermark: z.string().max(64).nullable().default(null),
  lastAttemptAt: z.string().max(64).nullable().default(null),
  lastStatus: z.enum(['idle', 'ok', 'error']).default('idle'),
  lastError: z.string().max(1_000).nullable().default(null),
  consecutiveFailures: z.number().int().nonnegative().default(0),
  totalItemsSynced: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type RetrievalSourceRecord = z.infer<typeof retrievalSourceRecordSchema>

export const RESEARCH_PUSH_MODES = ['instant', 'daily-digest', 'weekly-digest', 'feed-only'] as const
export const researchPushModeSchema = z.enum(RESEARCH_PUSH_MODES)
export type ResearchPushMode = z.infer<typeof researchPushModeSchema>

export const researchSubscriptionSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  actorId: z.string().trim().min(1).max(128),
  sourceId: z.string().trim().min(1).max(128),
  sourceName: z.string().trim().min(1).max(256).optional(),
  sourceKind: retrievalSourceKindSchema.optional(),
  providerId: retrievalProviderIdSchema.optional(),
  topicId: z.string().trim().max(128).nullable().default(null),
  filterKeywords: z.array(z.string().trim().min(1).max(128)).max(50).default([]),
  cadence: z.string().trim().min(1).max(64).default('daily 08:00'),
  pushMode: researchPushModeSchema.default('daily-digest'),
  scheduleId: z.string().trim().max(128).nullable().default(null),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type ResearchSubscription = z.infer<typeof researchSubscriptionSchema>

export const createResearchSubscriptionRequestSchema = z.object({
  kind: retrievalSourceKindSchema,
  providerId: retrievalProviderIdSchema.optional(),
  name: z.string().trim().min(1).max(256),
  stableKey: z.string().trim().min(1).max(512).optional(),
  issn: z.string().trim().min(4).max(32).optional(),
  feedUrl: z.string().trim().url().optional(),
  query: z.string().trim().min(1).max(512).optional(),
  topicId: z.string().trim().max(128).nullable().optional(),
  filterKeywords: z.array(z.string().trim().min(1).max(128)).max(50).default([]),
  cadence: z.string().trim().min(1).max(64).default('daily 08:00'),
  pushMode: researchPushModeSchema.default('daily-digest'),
}).strict()
export type CreateResearchSubscriptionRequest = z.infer<typeof createResearchSubscriptionRequestSchema>

export const ACTOR_FEED_STATUSES = ['unread', 'read', 'starred', 'dismissed'] as const
export const actorFeedStatusSchema = z.enum(ACTOR_FEED_STATUSES)
export type ActorFeedStatus = z.infer<typeof actorFeedStatusSchema>

export const researchActorFeedItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  actorId: z.string().trim().min(1).max(128),
  itemId: z.string().trim().min(1).max(256),
  subscriptionId: z.string().trim().max(128).nullable().default(null),
  matchReason: z.string().trim().max(512).default(''),
  status: actorFeedStatusSchema.default('unread'),
  starred: z.boolean().default(false),
  deliveredAt: z.string().max(64).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  item: retrievalItemSchema.optional(),
}).strict()
export type ResearchActorFeedItem = z.infer<typeof researchActorFeedItemSchema>

export const researchDigestSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  actorId: z.string().trim().min(1).max(128),
  period: z.enum(['daily', 'weekly']),
  title: z.string().trim().min(1).max(256),
  summary: z.string().max(20_000),
  itemIds: z.array(z.string().trim().min(1).max(256)).max(200),
  deliveredChannels: z.array(z.string().trim().min(1).max(128)).default([]),
  createdAt: z.string(),
}).strict()
export type ResearchDigest = z.infer<typeof researchDigestSchema>

// Phase 2 pre-reserved contracts (Sage-Med-Harness 4-stage honest receipt + external-tool descriptor)
export const VERIFICATION_STAGE_STATES = ['verified', 'failed', 'unverified'] as const
export const verificationStageStateSchema = z.enum(VERIFICATION_STAGE_STATES)
export type VerificationStageState = z.infer<typeof verificationStageStateSchema>

export const skillVerificationReceiptSchema = z.object({
  skillId: z.string().trim().min(1).max(256),
  version: z.string().trim().min(1).max(64),
  upstreamRepository: z.string().trim().max(512).optional(),
  upstreamRevision: z.string().trim().max(128).optional(),
  stages: z.object({
    installation: verificationStageStateSchema.default('unverified'),
    activation: verificationStageStateSchema.default('unverified'),
    startup: verificationStageStateSchema.default('unverified'),
    business: verificationStageStateSchema.default('unverified'),
  }).strict(),
  checkedAt: z.string().trim().min(1).max(64),
}).strict()
export type SkillVerificationReceipt = z.infer<typeof skillVerificationReceiptSchema>

export const externalToolProviderDescriptorSchema = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(256),
  transport: z.enum(['mcp-stdio', 'mcp-http', 'cli']),
  capabilities: z.array(z.enum(['search', 'fetch', 'sync', 'discover'])).min(1),
  upstreamSource: z.string().trim().max(512).optional(),
  upstreamRevision: z.string().trim().max(128).optional(),
  enabled: z.boolean().default(false),
}).strict()
export type ExternalToolProviderDescriptor = z.infer<typeof externalToolProviderDescriptorSchema>
