import { z } from 'zod'
import { commandResponseSchema } from './his.ts'
import { modelPriceSnapshotSchema, modelUsageCostSchema, modelPricingDecimalMicro } from './model-pricing.ts'

const identifier = z.string().min(1).max(256).regex(/^[\p{L}\p{N}_.:/@+{}"[\], -]+$/u)
const modelName = z.string().min(1).max(1024).regex(/^[\p{L}\p{N}_.:/@+{}"[\], -]+$/u)
const count = z.number().int().nonnegative().safe().nullable()
const money = z.number().nonnegative().refine(value => {
  try { modelPricingDecimalMicro(value); return true } catch { return false }
}, 'Expected a safe amount with at most six decimal places').nullable()
export const modelUsageReservationBoundarySchema = z.object({
  adapter: z.enum(['openai-chat', 'dsh-bridge', 'dsh-host', 'pi-agent']), version: identifier,
  inputTokens: count, outputTokens: count,
  reason: z.enum(['output-limit-unbounded', 'adapter-metering-unavailable']).nullable(),
}).strict()
export type ModelUsageReservationBoundary = z.infer<typeof modelUsageReservationBoundarySchema>
export const modelUsageCorrectionSchema = z.object({
  revision: z.number().int().nonnegative().safe(), at: z.iso.datetime(), actorId: identifier,
  evidence: identifier, kind: z.enum(['reconcile', 'reprice']),
  totalTokens: count, cny: money,
  priceSnapshot: modelPriceSnapshotSchema.nullable(), cost: modelUsageCostSchema.nullable(),
}).strict()
export const modelUsageReconcileSchema = z.object({
  expectedRevision: z.number().int().nonnegative().safe(), evidence: identifier,
  totalTokens: z.number().int().nonnegative().safe().optional(), cny: money.unwrap().optional(),
}).strict()
export const modelUsageRepriceSchema = z.object({ expectedRevision: z.number().int().nonnegative().safe(), evidence: identifier }).strict()
export const modelUsageFeatureSchema = z.enum(['patient_persona', 'patient_dialogue_reply',
  'consultation_history_increment', 'consultation_history_summary', 'investigation_result',
  'investigation_service_result', 'laboratory_service_enrichment', 'doctor_recommendations',
  'doctor_recommendation_history_selection', 'doctor_recommendation_history_consolidation',
  'doctor_recommendation_catalog_selection', 'doctor_recommendation_verification',
  'inpatient_drg_recommendation', 'inpatient_drg_verification',
  'clinical_document_quality', 'clinical_document_quality_verification', 'doctor_delegation',
  'clinician_assistant', 'clinician_assistant_compaction', 'clinician_assistant_side_chat',
  'provider_connection_test',
  'previsit_intake', 'previsit_patient', 'followup_agent', 'clinical_digest', 'background_draft',
  'external_document_extraction'])
export type ModelUsageFeature = z.infer<typeof modelUsageFeatureSchema>
export const modelUsagePrioritySchema = z.enum(['interactive', 'background'])
export type ModelUsagePriority = z.infer<typeof modelUsagePrioritySchema>
export const modelUsageUrgencySchema = z.enum(['urgent', 'routine'])
export type ModelUsageUrgency = z.infer<typeof modelUsageUrgencySchema>
export const DEFAULT_BACKGROUND_SHARE_PERCENT = 50
export const DEFAULT_BACKGROUND_MODEL_USAGE_FEATURES = [
  'previsit_intake',
  'followup_agent',
  'clinical_digest',
  'background_draft',
  'external_document_extraction',
] as const satisfies readonly ModelUsageFeature[]
const DEFAULT_BACKGROUND_FEATURE_SET: ReadonlySet<ModelUsageFeature> = new Set(DEFAULT_BACKGROUND_MODEL_USAGE_FEATURES)
export function defaultModelUsageFeaturePriority(feature: ModelUsageFeature): ModelUsagePriority {
  return DEFAULT_BACKGROUND_FEATURE_SET.has(feature) ? 'background' : 'interactive'
}
export const modelUsageSourceSchema = z.object({
  kind: z.enum(['case', 'turn', 'recording-source', 'batch', 'report', 'job', 'document', 'unknown']),
  id: identifier,
  relationship: z.enum(['trigger', 'evidence']),
}).strict()
/** Server-created metadata only; never inferred from prompt or model text. */
export const modelUsageContextSchema = z.object({
  workspaceId: identifier, epoch: identifier, taskId: identifier,
  actorId: identifier.optional(), practitionerRoleId: identifier.optional(),
  caseId: identifier.optional(), encounterId: identifier.optional(),
  stage: identifier, trigger: z.enum(['automatic', 'manual', 'recovery', 'unknown']),
  sources: z.array(modelUsageSourceSchema).max(256),
}).strict()
export type ModelUsageContext = z.infer<typeof modelUsageContextSchema>

/** Input includes cached input; output includes reasoning. Subsets are never added twice. */
export const modelTokenUsageSchema = z.object({
  inputTokens: count, outputTokens: count, cachedInputTokens: count,
  reasoningOutputTokens: count, totalTokens: count,
  mapping: z.enum(['openai-v1', 'dsh-v1', 'unknown']),
  raw: z.discriminatedUnion('format', [
    z.object({ format: z.literal('openai'), promptTokens: count, completionTokens: count,
      cachedPromptTokens: count, reasoningCompletionTokens: count, totalTokens: count }).strict(),
    z.object({ format: z.literal('dsh'), uncachedInputTokens: count, outputTokens: count,
      cacheReadTokens: count, cacheWriteTokens: count, reasoningTokens: count, totalTokens: count }).strict(),
  ]).optional(),
}).strict()
export type ModelTokenUsage = z.infer<typeof modelTokenUsageSchema>
export const unknownModelTokenUsage: ModelTokenUsage = {
  inputTokens: null, outputTokens: null, cachedInputTokens: null,
  reasoningOutputTokens: null, totalTokens: null, mapping: 'unknown',
}

/** Usage snapshots replace reported counters; omitted counters cannot erase known consumption. */
export function mergeModelTokenUsage(known: ModelTokenUsage, next: ModelTokenUsage): ModelTokenUsage {
  let raw = next.raw ?? known.raw
  if (known.raw?.format === 'dsh' && next.raw?.format === 'dsh') {
    raw = { format: 'dsh', uncachedInputTokens: next.raw.uncachedInputTokens ?? known.raw.uncachedInputTokens,
      outputTokens: next.raw.outputTokens ?? known.raw.outputTokens,
      cacheReadTokens: next.raw.cacheReadTokens ?? known.raw.cacheReadTokens,
      cacheWriteTokens: next.raw.cacheWriteTokens ?? known.raw.cacheWriteTokens,
      reasoningTokens: next.raw.reasoningTokens ?? known.raw.reasoningTokens, totalTokens: next.raw.totalTokens ?? known.raw.totalTokens }
  } else if (known.raw?.format === 'openai' && next.raw?.format === 'openai') {
    raw = { format: 'openai', promptTokens: next.raw.promptTokens ?? known.raw.promptTokens,
      completionTokens: next.raw.completionTokens ?? known.raw.completionTokens,
      cachedPromptTokens: next.raw.cachedPromptTokens ?? known.raw.cachedPromptTokens,
      reasoningCompletionTokens: next.raw.reasoningCompletionTokens ?? known.raw.reasoningCompletionTokens,
      totalTokens: next.raw.totalTokens ?? known.raw.totalTokens }
  }
  const merged: ModelTokenUsage = {
    inputTokens: next.inputTokens ?? known.inputTokens,
    outputTokens: next.outputTokens ?? known.outputTokens,
    cachedInputTokens: next.cachedInputTokens ?? known.cachedInputTokens,
    reasoningOutputTokens: next.reasoningOutputTokens ?? known.reasoningOutputTokens,
    totalTokens: next.totalTokens ?? known.totalTokens,
    mapping: next.mapping === 'unknown' ? known.mapping : next.mapping,
    ...(raw === undefined ? {} : { raw }),
  }
  if (raw?.format === 'dsh' && next.raw?.format === 'dsh') {
    const knownDsh = known.raw?.format === 'dsh' ? known.raw : undefined
    const nextDsh = next.raw?.format === 'dsh' ? next.raw : undefined
    const cacheChanged = knownDsh !== undefined && nextDsh !== undefined
      && (['cacheReadTokens', 'cacheWriteTokens'] as const)
        .some(counter => nextDsh[counter] !== null && nextDsh[counter] !== knownDsh[counter])
    const inputChanged = cacheChanged || knownDsh !== undefined && nextDsh !== undefined
      && nextDsh.uncachedInputTokens !== null && nextDsh.uncachedInputTokens !== knownDsh.uncachedInputTokens
    // Aggregate counters depend on the merged disjoint counters, not an older snapshot's totals.
    if (raw.uncachedInputTokens !== null && raw.cacheReadTokens !== null && raw.cacheWriteTokens !== null) {
      const cached = raw.cacheReadTokens + raw.cacheWriteTokens
      if (cacheChanged || merged.cachedInputTokens === null) {
        merged.cachedInputTokens = next.cachedInputTokens ?? (Number.isSafeInteger(cached) ? cached : null)
      }
      const input = merged.cachedInputTokens === null ? null : raw.uncachedInputTokens + merged.cachedInputTokens
      if (inputChanged || merged.inputTokens === null) {
        merged.inputTokens = next.inputTokens ?? (Number.isSafeInteger(input) ? input : null)
      }
    } else if (inputChanged && next.inputTokens === null) {
      merged.inputTokens = null
      if (cacheChanged) merged.cachedInputTokens = next.cachedInputTokens
    }
  }
  const changed = merged.inputTokens !== known.inputTokens || merged.outputTokens !== known.outputTokens
  if (merged.mapping === 'dsh-v1' && (next.raw?.format === 'dsh' || changed)) {
    const total = merged.inputTokens === null || merged.outputTokens === null ? null : merged.inputTokens + merged.outputTokens
    const inconsistent = next.totalTokens === null && next.raw?.totalTokens != null
    if (inconsistent) merged.totalTokens = null
    else if (total !== null) merged.totalTokens = Number.isSafeInteger(total) ? total : null
    else if (changed) merged.totalTokens = next.totalTokens
  }
  return merged
}
export const modelUsageConfigurationSchema = z.object({
  reasoningEffort: identifier.nullable(), outputLimit: count,
}).strict()
export type ModelUsageConfiguration = z.infer<typeof modelUsageConfigurationSchema>
export const modelUsageOutcomeSchema = z.object({
  status: z.enum(['succeeded', 'failed', 'cancelled', 'unknown']),
  dispatch: z.enum(['dispatched', 'not-dispatched', 'unknown']).optional(),
  usage: modelTokenUsageSchema,
  actualModel: modelName.optional(), providerRequestId: identifier.optional(),
  reasoningEffort: modelUsageConfigurationSchema.shape.reasoningEffort.optional(),
  outputLimit: modelUsageConfigurationSchema.shape.outputLimit.optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
}).strict()
export type ModelUsageOutcome = z.infer<typeof modelUsageOutcomeSchema>
export const modelUsageAttemptSchema = z.object({
  id: z.string().uuid(), context: modelUsageContextSchema, feature: modelUsageFeatureSchema,
  provider: identifier, requestedModel: modelName, actualModel: modelName.nullable(),
  ...modelUsageConfigurationSchema.shape,
  kind: z.enum(['initial', 'format-repair', 'rate-limit-retry']),
  status: z.enum(['in-flight', 'succeeded', 'failed', 'cancelled', 'unknown']),
  dispatch: z.enum(['dispatched', 'not-dispatched', 'unknown']).default('unknown'),
  startedAt: z.string().datetime(), endedAt: z.string().datetime().nullable(),
  providerRequestId: identifier.nullable(), httpStatus: z.number().int().nullable(),
  usage: modelTokenUsageSchema,
  cost: modelUsageCostSchema,
  priceSnapshot: modelPriceSnapshotSchema.nullable().default(null),
  reservationBoundary: modelUsageReservationBoundarySchema.nullable().default(null),
  effectiveCost: modelUsageCostSchema.optional(),
  accounting: z.object({ totalTokens: count, cny: money }).strict().optional(),
  corrections: z.array(modelUsageCorrectionSchema).default([]),
}).strict()
export type ModelUsageAttempt = z.infer<typeof modelUsageAttemptSchema>
export const modelUsageFilterSchema = z.object({
  from: z.string().date().optional(), to: z.string().date().optional(),
  feature: modelUsageFeatureSchema.optional(), provider: identifier.optional(), model: modelName.optional(),
  status: modelUsageAttemptSchema.shape.status.optional(), caseId: identifier.optional(),
  taskId: identifier.optional(), stage: identifier.optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict().refine(filter => (filter.taskId === undefined && filter.stage === undefined) || filter.caseId !== undefined,
  { message: 'Task and stage filters require a case', path: ['caseId'] })
export type ModelUsageFilter = z.infer<typeof modelUsageFilterSchema>
const tokenSummaryShape = {
  knownTokens: z.number().nonnegative(), knownInputTokens: z.number().nonnegative(), knownOutputTokens: z.number().nonnegative(),
  unknownInputTokenRequests: z.number().int().nonnegative(), unknownOutputTokenRequests: z.number().int().nonnegative(),
}
const requestTotalsSchema = z.object({
  requests: z.number().int().nonnegative(), inFlight: z.number().int().nonnegative(),
  unknownRequests: z.number().int().nonnegative(), ...tokenSummaryShape,
  unknownTokenRequests: z.number().int().nonnegative(), unpricedRequests: z.number().int().nonnegative(),
  cny: money,
}).strict()
const totalsSchema = requestTotalsSchema.extend({
  reservedTokens: z.number().nonnegative().default(0), reservedCny: z.number().nonnegative().default(0),
  tokensUnknownReservations: z.number().int().nonnegative().default(0), cnyUnknownReservations: z.number().int().nonnegative().default(0),
}).strict()
export const modelUsageOverviewSchema = z.object({
  totals: totalsSchema,
  trend: z.array(z.object({ date: z.string().date(), requests: z.number().int(), ...tokenSummaryShape }).strict()),
  features: z.array(z.object({ feature: modelUsageFeatureSchema, requests: z.number().int(), ...tokenSummaryShape }).strict()),
  stages: z.array(requestTotalsSchema.extend({ stage: identifier })).optional(),
  coverage: z.literal('server-direct-bridge-and-host'),
  policy: z.object({ enabled: z.boolean(), requests: count, tokens: count, cny: money }).strict(),
}).strict()
export type ModelUsageOverview = z.infer<typeof modelUsageOverviewSchema>
export const modelUsageListSchema = z.object({ items: z.array(modelUsageAttemptSchema), total: z.number().int().nonnegative() }).strict()

export const modelUsageRetentionUpdateSchema = z.object({
  days: z.number().int().positive().safe().nullable(),
  expectedVersion: z.number().int().positive().safe(),
}).strict()
export const modelUsageRetentionSchema = z.object({
  days: modelUsageRetentionUpdateSchema.shape.days,
  version: z.number().int().positive().safe(),
  compactedRequests: z.number().int().nonnegative().safe(),
  lastCompactedAt: z.iso.datetime().nullable(),
}).strict()
export type ModelUsageRetentionUpdate = z.infer<typeof modelUsageRetentionUpdateSchema>
export type ModelUsageRetention = z.infer<typeof modelUsageRetentionSchema>

export const modelUsageBackgroundSharePercentSchema = z.number().int().min(0).max(100)
export const modelUsageConcurrencyLimitSchema = z.number().int().min(1).max(1024).nullable()
export const modelUsagePolicyConfigSchema = z.object({
  enabled: z.boolean().default(true), requests: count.default(null), automaticRetries: z.boolean().default(true),
  tokens: count.optional(), cny: money.optional(),
  backgroundSharePercent: modelUsageBackgroundSharePercentSchema.optional(),
}).strict()
export type ModelUsagePolicyConfig = z.infer<typeof modelUsagePolicyConfigSchema>
export const modelUsageControlUpdateSchema = modelUsagePolicyConfigSchema.pick({ enabled: true, requests: true, automaticRetries: true }).required().extend({
  expectedVersion: z.number().int().positive().safe(),
  tokens: count.optional(), cny: money.optional(),
  backgroundSharePercent: modelUsageBackgroundSharePercentSchema.optional(),
}).strict()
export type ModelUsageControlUpdate = z.infer<typeof modelUsageControlUpdateSchema>
export const modelUsageControlCodeSchema = z.enum([
  'MODEL_DISABLED',
  'MODEL_REQUEST_LIMIT',
  'MODEL_TOKEN_LIMIT',
  'MODEL_CNY_LIMIT',
  'MODEL_METERING_UNAVAILABLE',
  'MODEL_RETRY_DISABLED',
  'MODEL_LEDGER_UNAVAILABLE',
  'MODEL_CONCURRENCY_LIMIT',
  'MODEL_BACKGROUND_SHARE_LIMIT',
])
export const modelUsageControlScopeSchema = z.enum(['workspace', 'deployment', 'feature'])
export type ModelUsageControlScope = z.infer<typeof modelUsageControlScopeSchema>
export const modelUsageRejectionDimensionSchema = z.enum(['requests', 'tokens', 'cny', 'concurrency'])
export type ModelUsageRejectionDimension = z.infer<typeof modelUsageRejectionDimensionSchema>
const controlScopeSchema = modelUsagePolicyConfigSchema.required().extend({
  backgroundSharePercent: modelUsageBackgroundSharePercentSchema.default(DEFAULT_BACKGROUND_SHARE_PERCENT),
  version: z.number().int().positive(), requestsStartedAt: z.iso.datetime().nullable(),
  used: z.number().int().nonnegative().safe(), reserved: z.number().int().nonnegative().safe(), remaining: count,
  tokensStartedAt: z.iso.datetime().nullable(), tokensUsed: z.number().int().nonnegative().safe(), tokensReserved: z.number().int().nonnegative().safe(), tokensRemaining: count,
  cnyStartedAt: z.iso.datetime().nullable(), cnyUsed: money.unwrap(), cnyReserved: money.unwrap(), cnyRemaining: money,
  tokensUnknownReservations: z.number().int().nonnegative(), cnyUnknownReservations: z.number().int().nonnegative(),
}).strict()
export const modelUsageControlSchema = z.object({
  workspace: controlScopeSchema, deployment: controlScopeSchema.nullable(),
  effective: z.object({ enabled: z.boolean(), automaticRetries: z.boolean() }).strict(),
  waiting: z.number().int().nonnegative(), inFlight: z.number().int().nonnegative(),
  lastRejection: z.object({
    code: modelUsageControlCodeSchema,
    scope: modelUsageControlScopeSchema,
    feature: modelUsageFeatureSchema.nullable().default(null),
    at: z.iso.datetime(),
    dimension: modelUsageRejectionDimensionSchema.nullable().default(null),
    remaining: z.number().nonnegative().nullable().default(null),
    required: z.number().nonnegative().nullable().default(null),
  }).strict().nullable(),
}).strict()
export type ModelUsageControl = z.infer<typeof modelUsageControlSchema>

export const modelUsageFeatureQuotaItemSchema = z.object({
  feature: modelUsageFeatureSchema,
  configured: z.boolean(),
  priority: modelUsagePrioritySchema,
  defaultPriority: modelUsagePrioritySchema,
  enabled: z.boolean(),
  requests: count,
  concurrencyLimit: modelUsageConcurrencyLimitSchema,
  version: z.number().int().nonnegative().safe(),
  requestsStartedAt: z.iso.datetime().nullable(),
  used: z.number().int().nonnegative().safe(),
  reserved: z.number().int().nonnegative().safe(),
  remaining: count,
  inFlight: z.number().int().nonnegative().safe(),
  tokens: count,
  tokensStartedAt: z.iso.datetime().nullable(),
  tokensUsed: z.number().int().nonnegative().safe(),
  tokensReserved: z.number().int().nonnegative().safe(),
  tokensRemaining: count,
  tokensUnknownReservations: z.number().int().nonnegative().safe(),
  cny: money,
  cnyStartedAt: z.iso.datetime().nullable(),
  cnyUsed: money.unwrap(),
  cnyReserved: money.unwrap(),
  cnyRemaining: money,
  cnyUnknownReservations: z.number().int().nonnegative().safe(),
}).strict()
export type ModelUsageFeatureQuotaItem = z.infer<typeof modelUsageFeatureQuotaItemSchema>

export const modelUsageFeatureQuotasResponseSchema = z.object({
  workspaceId: identifier,
  items: z.array(modelUsageFeatureQuotaItemSchema),
}).strict()
export type ModelUsageFeatureQuotasResponse = z.infer<typeof modelUsageFeatureQuotasResponseSchema>

export const modelUsageFeatureQuotaUpdateBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative().safe(),
  priority: modelUsagePrioritySchema.optional(),
  enabled: z.boolean().optional(),
  requests: count.optional(),
  tokens: count.optional(),
  cny: money.optional(),
  concurrencyLimit: modelUsageConcurrencyLimitSchema.optional(),
}).strict()
export type ModelUsageFeatureQuotaUpdateBody = z.infer<typeof modelUsageFeatureQuotaUpdateBodySchema>

export const modelUsageFeatureQuotaUpdateInputSchema = modelUsageFeatureQuotaUpdateBodySchema.extend({
  feature: modelUsageFeatureSchema,
}).strict()
export type ModelUsageFeatureQuotaUpdateInput = z.infer<typeof modelUsageFeatureQuotaUpdateInputSchema>

export const modelUsageFeatureQuotaUpdateResponseSchema = commandResponseSchema(modelUsageFeatureQuotaItemSchema)
export type ModelUsageFeatureQuotaUpdateResponse = z.infer<typeof modelUsageFeatureQuotaUpdateResponseSchema>

export const hostDoctorUsageAdmissionSchema = z.object({
  permit: z.string().min(32).max(8192), provider: identifier, model: modelName,
  reasoningEffort: identifier.optional(),
  reservationBoundary: modelUsageReservationBoundarySchema.optional(),
}).strict()
export const hostDoctorRecognitionTimeoutMs = 30_000
export const hostDoctorUsagePermitSchema = z.object({
  attemptId: z.uuid(), receipt: z.string().min(32).max(8192),
}).strict()
export const hostDoctorUsageObservationSchema = hostDoctorUsagePermitSchema.extend({
  phase: z.enum(['progress', 'terminal']).default('terminal'), outcome: modelUsageOutcomeSchema,
}).strict().refine(input => input.phase !== 'progress' || input.outcome.status === 'unknown', 'Progress cannot claim a terminal outcome')
