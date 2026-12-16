import { z } from 'zod'
import {
  ARTIFACT_MAX_TITLE_LENGTH,
  artifactKindSchema,
  artifactSourcesArraySchema,
  focusedArtifactContextSchema,
} from './artifacts.ts'
import { reviewedInvestigationServiceSchema } from './investigation-billing.ts'
import { medicationRouteSchema } from './medication-safety.ts'
import { openArtifactPendingWakeSchema } from './open-artifact.ts'
import {
  referenceConceptSnapshotSchema,
  referenceMedicationProductSchema,
} from './reference-data.ts'

export const LLM_RUNTIME_HEADERS = {
  mode: 'x-clinmesh-llm-mode',
  provider: 'x-clinmesh-llm-provider',
  localProvider: 'x-clinmesh-llm-local-provider',
  baseUrl: 'x-clinmesh-llm-base-url',
  modelId: 'x-clinmesh-llm-model',
  apiKey: 'x-clinmesh-llm-api-key',
  reasoningEffort: 'x-clinmesh-llm-reasoning',
  thinkingMode: 'x-clinmesh-llm-thinking-mode',
} as const

export const llmProviderKindSchema = z.enum([
  'openai-compatible',
  'anthropic',
  'gemini',
  'mock',
])
export type LlmProviderKind = z.infer<typeof llmProviderKindSchema>

export const llmModeSchema = z.enum(['live', 'mock', 'local'])
export type LlmMode = z.infer<typeof llmModeSchema>

export const llmReasoningEffortSchema = z.enum([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
export type LlmReasoningEffort = z.infer<typeof llmReasoningEffortSchema>

export const llmThinkingModeSchema = z.enum(['auto', 'adaptive', 'budget'])
export type LlmThinkingMode = z.infer<typeof llmThinkingModeSchema>

export const llmLocalSourceSchema = z.enum(['pi', 'claude', 'codex'])
export type LlmLocalSource = z.infer<typeof llmLocalSourceSchema>

export const llmCatalogApiSchema = z.enum([
  'openai-completions',
  'openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
  'google-generative-ai',
  'mock',
])
export type LlmCatalogApi = z.infer<typeof llmCatalogApiSchema>

export const llmAgentRoleSchema = z.enum(['patient', 'assistant'])
export type LlmAgentRole = z.infer<typeof llmAgentRoleSchema>

export const llmAgentModelConfigSchema = z.object({
  provider: llmProviderKindSchema,
  baseUrl: z.string().max(500).optional(),
  modelId: z.string().min(1).max(200),
  reasoningEffort: llmReasoningEffortSchema,
  thinkingMode: llmThinkingModeSchema.optional(),
}).strict()
export type LlmAgentModelConfig = z.infer<typeof llmAgentModelConfigSchema>

export const testLlmProviderRequestSchema = z.object({
  mode: llmModeSchema,
  provider: llmProviderKindSchema.optional(),
  localProviderId: z.string().min(1).max(120).optional(),
  baseUrl: z.string().max(500).optional(),
  modelId: z.string().min(1).max(200),
  reasoningEffort: llmReasoningEffortSchema.optional(),
  thinkingMode: llmThinkingModeSchema.optional(),
}).strict()
export type TestLlmProviderRequest = z.infer<typeof testLlmProviderRequestSchema>

export const testLlmProviderResponseSchema = z.object({
  ok: z.boolean(),
  provider: z.string().min(1),
  modelId: z.string(),
  latencyMs: z.number().int().nonnegative(),
  replyPreview: z.string().optional(),
  errorCode: z.string().optional(),
  message: z.string(),
}).strict()
export type TestLlmProviderResponse = z.infer<typeof testLlmProviderResponseSchema>

export const llmProviderStatusResponseSchema = z.object({
  serverDefaultConfigured: z.boolean(),
  serverDefaultProvider: llmProviderKindSchema.nullable(),
  serverDefaultModel: z.string().nullable(),
}).strict()
export type LlmProviderStatusResponse = z.infer<typeof llmProviderStatusResponseSchema>

export const llmCatalogModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  api: llmCatalogApiSchema,
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  reasoning: z.boolean(),
  supportedThinkingLevels: z.array(llmReasoningEffortSchema),
  supportsAdaptiveThinking: z.boolean(),
  defaultThinkingLevel: llmReasoningEffortSchema.optional(),
  isDefault: z.boolean().optional(),
}).strict()
export type LlmCatalogModel = z.infer<typeof llmCatalogModelSchema>

export const llmLocalProviderSummarySchema = z.object({
  id: z.string().min(1),
  source: llmLocalSourceSchema,
  providerKey: z.string().min(1),
  displayName: z.string().min(1),
  api: llmCatalogApiSchema,
  baseUrlHost: z.string().nullable(),
  originPath: z.string().min(1),
  authReady: z.boolean(),
  authKind: z.enum(['api-key', 'bearer-token', 'oauth', 'env-var', 'none']),
  defaultModelId: z.string().nullable(),
  defaultThinkingLevel: llmReasoningEffortSchema.nullable(),
  models: z.array(llmCatalogModelSchema),
}).strict()
export type LlmLocalProviderSummary = z.infer<typeof llmLocalProviderSummarySchema>

export const llmProviderCatalogResponseSchema = z.object({
  discoveryEnabled: z.boolean(),
  scannedAt: z.string(),
  serverDefault: llmProviderStatusResponseSchema,
  localProviders: z.array(llmLocalProviderSummarySchema),
}).strict()
export type LlmProviderCatalogResponse = z.infer<typeof llmProviderCatalogResponseSchema>

export const agentSessionKindSchema = z.enum([
  'clinician-assistant',
  'patient-agent',
])
export type AgentSessionKind = z.infer<typeof agentSessionKindSchema>

export const agentSessionScopeSchema = z.object({
  workspaceId: z.string().min(1),
  epoch: z.string().min(1),
  roleCode: z.string().min(1),
  encounterId: z.string().min(1).nullable(),
  caseId: z.string().min(1).nullable(),
  patientId: z.string().min(1).nullable(),
}).strict()
export type AgentSessionScope = z.infer<typeof agentSessionScopeSchema>

export const agentContentBlockSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string(),
  }).strict(),
  z.object({
    type: z.literal('thinking'),
    thinking: z.string(),
    redacted: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal('tool-call'),
    callId: z.string().min(1),
    name: z.string().min(1),
    argumentsJson: z.string(),
    status: z.enum(['pending', 'running', 'done', 'error']),
    output: z.string().optional(),
    isError: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal('widget'),
    callId: z.string().min(1),
    title: z.string().max(ARTIFACT_MAX_TITLE_LENGTH),
    status: z.enum(['streaming', 'ready', 'error', 'cancelled']),
    runtimeVersion: z.string().min(1),
    revision: z.number().int().nonnegative(),
    previewHtml: z.string().optional(),
    contentRef: z.string().min(1).optional(),
    sources: artifactSourcesArraySchema.optional(),
    contentBytes: z.number().int().nonnegative().optional(),
    error: z.string().max(1_000).optional(),
  }).strict(),
  z.object({
    type: z.literal('artifact'),
    callId: z.string().min(1),
    artifactId: z.string().min(1),
    versionId: z.string().min(1),
    revision: z.number().int().positive(),
    artifactType: artifactKindSchema,
    title: z.string().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
    status: z.enum(['ready', 'error']),
    sources: artifactSourcesArraySchema.optional(),
    error: z.string().max(1_000).optional(),
  }).strict(),
  z.object({
    type: z.literal('open-artifact'),
    callId: z.string().min(1),
    artifactId: z.string().min(1),
    url: z.string().min(1),
    viewUrl: z.string().nullable().optional(),
    artifactType: z.string().min(1),
    title: z.string().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
    status: z.enum(['ready', 'error']),
    error: z.string().max(1_000).optional(),
  }).strict(),
])
export type AgentContentBlock = z.infer<typeof agentContentBlockSchema>

export const contextItemKindSchema = z.enum([
  'INSTRUCTIONS',
  'CLINICAL_CONTEXT',
  'COMPACTED_SUMMARY',
  'TOOL_DEFINITION',
  'USER_MESSAGE',
  'ASSISTANT_MESSAGE',
  'REASONING',
  'TOOL_CALL',
  'TOOL_RESULT',
])
export type ContextItemKind = z.infer<typeof contextItemKindSchema>

export const toolDefinitionSourceSchema = z.enum(['BUILTIN', 'EXTENSION'])
export type ToolDefinitionSource = z.infer<typeof toolDefinitionSourceSchema>

export const modelCallPurposeSchema = z.enum(['TURN', 'COMPACTION'])
export type ModelCallPurpose = z.infer<typeof modelCallPurposeSchema>

export const modelCallStatusSchema = z.enum(['COMPLETED', 'ERROR', 'ABORTED'])
export type ModelCallStatus = z.infer<typeof modelCallStatusSchema>

export const modelCallUsageSourceSchema = z.enum(['PROVIDER', 'ESTIMATED', 'SIMULATED'])
export type ModelCallUsageSource = z.infer<typeof modelCallUsageSourceSchema>

export const contextItemSchema = z.object({
  kind: contextItemKindSchema,
  blobId: z.string().min(1),
  content: z.string(),
  tokens: z.number().int().nonnegative(),
  label: z.string().optional(),
  source: toolDefinitionSourceSchema.optional(),
  entryId: z.number().int().positive().optional(),
}).strict()
export type ContextItem = z.infer<typeof contextItemSchema>

export const modelCallUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  source: modelCallUsageSourceSchema,
}).strict()
export type ModelCallUsage = z.infer<typeof modelCallUsageSchema>

export const contextKindTokenMapSchema = z.object({
  INSTRUCTIONS: z.number().int().nonnegative(),
  CLINICAL_CONTEXT: z.number().int().nonnegative(),
  COMPACTED_SUMMARY: z.number().int().nonnegative(),
  TOOL_DEFINITION: z.number().int().nonnegative(),
  USER_MESSAGE: z.number().int().nonnegative(),
  ASSISTANT_MESSAGE: z.number().int().nonnegative(),
  REASONING: z.number().int().nonnegative(),
  TOOL_CALL: z.number().int().nonnegative(),
  TOOL_RESULT: z.number().int().nonnegative(),
}).strict()
export type ContextKindTokenMap = z.infer<typeof contextKindTokenMapSchema>

export const modelCallEstimateSchema = z.object({
  byKind: contextKindTokenMapSchema,
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  excludedTokens: z.number().int().nonnegative(),
}).strict()
export type ModelCallEstimate = z.infer<typeof modelCallEstimateSchema>

export const modelCallSummarySchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().positive(),
  purpose: modelCallPurposeSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  startedAt: z.string(),
  endedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  ttftMs: z.number().int().nonnegative().optional(),
  tokensPerSecond: z.number().nonnegative().optional(),
  status: modelCallStatusSchema,
  errorMessage: z.string().optional(),
  usage: modelCallUsageSchema,
  estimate: modelCallEstimateSchema,
  includedCount: z.number().int().nonnegative(),
  excludedCount: z.number().int().nonnegative(),
  responseToolNames: z.array(z.string()),
  hasDetail: z.boolean(),
  assistantEntryId: z.number().int().positive().nullable().optional(),
}).strict()
export type ModelCallSummary = z.infer<typeof modelCallSummarySchema>

export const modelCallDetailSchema = modelCallSummarySchema.extend({
  included: z.array(contextItemSchema),
  excluded: z.array(contextItemSchema),
  response: z.array(contextItemSchema),
}).strict()
export type ModelCallDetail = z.infer<typeof modelCallDetailSchema>

export const contextEventKindSchema = z.enum(['COMPACT', 'RETRY_OMIT', 'RESET'])
export type ContextEventKind = z.infer<typeof contextEventKindSchema>

export const contextEventSummarySchema = z.object({
  id: z.string().min(1),
  kind: contextEventKindSchema,
  createdAt: z.string(),
  afterCallSeq: z.number().int().nonnegative(),
  removedCount: z.number().int().nonnegative(),
  reclaimedTokens: z.number().int().nonnegative(),
  summaryTokens: z.number().int().nonnegative(),
  summarizedByModel: z.boolean(),
  summaryPreview: z.string().optional(),
}).strict()
export type ContextEventSummary = z.infer<typeof contextEventSummarySchema>

export const sessionContextResponseSchema = z.object({
  sessionId: z.string().min(1),
  defaultContextWindow: z.number().int().positive(),
  modelCalls: z.array(modelCallSummarySchema),
  contextEvents: z.array(contextEventSummarySchema),
  latestCall: modelCallSummarySchema.nullable(),
}).strict()
export type SessionContextResponse = z.infer<typeof sessionContextResponseSchema>

export const modelCallDetailResponseSchema = z.object({
  modelCall: modelCallDetailSchema,
}).strict()
export type ModelCallDetailResponse = z.infer<typeof modelCallDetailResponseSchema>

export const ambientClinicalDocumentFieldKeySchema = z.enum([
  'chiefComplaint',
  'historyOfPresentIllness',
  'priorMedicalHistory',
  'menstrualHistory',
  'obstetricHistory',
  'familyHistory',
  'allergyHistory',
  'physicalExamination',
  'auxiliaryExamination',
  'assessment',
  'disposition',
  'followUp',
])
export type AmbientClinicalDocumentFieldKey = z.infer<typeof ambientClinicalDocumentFieldKeySchema>

export const ambientFieldProvenanceSchema = z.object({
  field: ambientClinicalDocumentFieldKeySchema,
  sourceTurnId: z.string().min(1),
  sourceTurnSequence: z.number().int().positive(),
  roundNumber: z.number().int().positive(),
  previousValue: z.string(),
  appliedValue: z.string(),
  updatedAt: z.string().min(1),
  status: z.enum(['active', 'accepted', 'reverted']),
}).strict()
export type AmbientFieldProvenance = z.infer<typeof ambientFieldProvenanceSchema>

export const ambientSuggestedActionSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string().min(1).max(120),
    kind: z.literal('ask-patient'),
    label: z.string().min(1).max(80),
    question: z.string().min(1).max(600),
    reason: z.string().max(240).optional(),
  }).strict(),
  z.object({
    id: z.string().min(1).max(120),
    kind: z.literal('assistant-action'),
    label: z.string().min(1).max(80),
    prompt: z.string().min(1).max(1_000),
    requiresConfirmationHint: z.boolean().optional(),
  }).strict(),
  z.object({
    id: z.string().min(1).max(120),
    kind: z.literal('inspect-record'),
    label: z.string().min(1).max(80),
    target: z.enum([
      'record',
      'diagnosis',
      'laboratory',
      'prescription',
      'inpatient-referral',
      'complete-encounter',
      'guidelines',
    ]),
    field: ambientClinicalDocumentFieldKeySchema.optional(),
  }).strict(),
])
export type AmbientSuggestedAction = z.infer<typeof ambientSuggestedActionSchema>

export const ambientClinicalMilestoneKindSchema = z.enum([
  'emr-signed',
  'diagnosis-confirmed',
  'reports-acknowledged',
  'diagnosis-updated',
  'emr-revised',
  'prescription-finalized',
])
export type AmbientClinicalMilestoneKind = z.infer<typeof ambientClinicalMilestoneKindSchema>

export const ambientTriggerMetaSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ambient-consultation'),
    clueTurnSequenceTo: z.number().int().positive().nullable().optional(),
    clueOnly: z.boolean().optional(),
    turnSequenceFrom: z.number().int().positive(),
    turnSequenceTo: z.number().int().positive(),
    roundNumber: z.number().int().positive(),
    previewText: z.string().max(240),
  }).strict(),
  z.object({
    kind: z.literal('ambient-milestone'),
    milestone: ambientClinicalMilestoneKindSchema,
    eventKey: z.string().min(1).max(200),
    labelZh: z.string().min(1).max(80),
    previewText: z.string().max(240),
  }).strict(),
])
export type AmbientTriggerMeta = z.infer<typeof ambientTriggerMetaSchema>

export const ambientConsultationStateSchema = z.object({
  active: z.boolean(),
  lastProcessedTurnSequence: z.number().int().nonnegative(),
  pendingTurnSequence: z.number().int().nonnegative().nullable(),
  processedMilestoneKeys: z.array(z.string().min(1).max(200)).max(64).optional(),
  pendingMilestoneKeys: z.array(z.string().min(1).max(200)).max(32).optional(),
  lastSyncedAt: z.string().nullable(),
  recordLockedAfterSign: z.boolean(),
  fieldProvenance: z.record(z.string(), ambientFieldProvenanceSchema),
  latestSuggestedActions: z.array(ambientSuggestedActionSchema),
}).strict()
export type AmbientConsultationState = z.infer<typeof ambientConsultationStateSchema>

export const clinicalSuggestionDomainSchema = z.enum([
  'record',
  'diagnosis',
  'investigation',
  'prescription',
])
export type ClinicalSuggestionDomain = z.infer<typeof clinicalSuggestionDomainSchema>

export const clinicalSuggestionSourceSchema = z.enum([
  'agent',
  'ambient',
  'cds',
])
export type ClinicalSuggestionSource = z.infer<typeof clinicalSuggestionSourceSchema>

export const clinicalSuggestionStatusSchema = z.enum([
  'pending',
  'accepted',
  'dismissed',
])
export type ClinicalSuggestionStatus = z.infer<typeof clinicalSuggestionStatusSchema>

export const clinicalSuggestionInvestigationSubKindSchema = z.enum([
  'laboratory',
  'imaging',
  'pathology',
  'examination',
])
export type ClinicalSuggestionInvestigationSubKind = z.infer<typeof clinicalSuggestionInvestigationSubKindSchema>

const clinicalSuggestionBaseShape = {
  id: z.string().min(1).max(120),
  source: clinicalSuggestionSourceSchema,
  sourceLabel: z.string().min(1).max(80),
  title: z.string().min(1).max(160),
  status: clinicalSuggestionStatusSchema,
  autoApplied: z.boolean().optional(),
  rationale: z.string().max(1_000).optional(),
  evidence: z.string().max(1_000).optional(),
  guidelineRef: z.string().max(500).optional(),
  safetyWarning: z.string().max(500).optional(),
  safetyBlocker: z.string().max(500).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  sourceTurnId: z.string().min(1).optional(),
  roundNumber: z.number().int().positive().optional(),
}

const clinicalSuggestionReferenceProductSchema = referenceMedicationProductSchema.extend({
  defaultRouteCode: medicationRouteSchema.optional(),
  allowedRouteCodes: z.array(medicationRouteSchema).min(1).optional(),
}).strict()

export const clinicalSuggestionItemSchema = z.discriminatedUnion('domain', [
  z.object({
    ...clinicalSuggestionBaseShape,
    domain: z.literal('record'),
    field: ambientClinicalDocumentFieldKeySchema,
    proposedValue: z.string().min(1).max(4_000),
    mode: z.enum(['append', 'replace']).optional(),
    previousValue: z.string().max(4_000).optional(),
  }).strict(),
  z.object({
    ...clinicalSuggestionBaseShape,
    domain: z.literal('diagnosis'),
    catalogItemId: z.string().min(1).max(256),
    code: z.string().max(64).optional(),
    display: z.string().min(1).max(240),
    role: z.enum(['primary', 'secondary']),
    verificationStatus: z.enum(['unconfirmed', 'provisional', 'confirmed', 'refuted']),
    note: z.string().max(500).optional(),
    referenceConcept: referenceConceptSnapshotSchema.optional(),
  }).strict(),
  z.object({
    ...clinicalSuggestionBaseShape,
    domain: z.literal('investigation'),
    subKind: clinicalSuggestionInvestigationSubKindSchema,
    catalogItemId: z.string().min(1).max(256),
    display: z.string().min(1).max(240),
    indicationCode: z.string().max(64).optional(),
    indication: z.string().max(500).optional(),
    purpose: z.string().max(500).optional(),
    sourceProcedureReference: z.string().max(512).optional(),
    priceText: z.string().max(64).optional(),
    reviewedService: reviewedInvestigationServiceSchema.optional(),
    actionable: z.boolean().optional(),
    unavailableReason: z.string().max(240).optional(),
  }).strict(),
  z.object({
    ...clinicalSuggestionBaseShape,
    domain: z.literal('prescription'),
    catalogItemId: z.string().min(1).max(256),
    display: z.string().min(1).max(240),
    sourceTrack: z.enum(['hospital', 'reference']).optional(),
    doseText: z.string().min(1).max(256),
    frequencyCode: z.string().min(1).max(128),
    routeCode: z.string().min(1).max(64),
    courseDays: z.number().int().min(1).max(365),
    quantity: z.number().int().min(1).max(10_000),
    instructions: z.string().max(500).optional(),
    referenceProduct: clinicalSuggestionReferenceProductSchema.optional(),
  }).strict(),
])
export type ClinicalSuggestionItem = z.infer<typeof clinicalSuggestionItemSchema>

export const resolveClinicalSuggestionRequestSchema = z.object({
  action: z.enum(['accept', 'undo', 'dismiss', 'restore']),
}).strict()
export type ResolveClinicalSuggestionRequest = z.infer<typeof resolveClinicalSuggestionRequestSchema>

export const clinicalOverviewToneSchema = z.enum([
  'plain',
  'info',
  'success',
  'warning',
  'danger',
])
export type ClinicalOverviewTone = z.infer<typeof clinicalOverviewToneSchema>

export const clinicalOverviewDiagnosisItemSchema = z.object({
  name: z.string().min(1).max(160),
  code: z.string().max(40).optional(),
  roleLabel: z.string().min(1).max(40).optional(),
  tone: clinicalOverviewToneSchema.optional(),
  rationale: z.string().min(1).max(600),
  missingEvidence: z.string().max(400).optional(),
}).strict()
export type ClinicalOverviewDiagnosisItem = z.infer<typeof clinicalOverviewDiagnosisItemSchema>

export const clinicalOverviewPlanItemSchema = z.object({
  name: z.string().min(1).max(160),
  statusLabel: z.string().max(40).optional(),
  tone: clinicalOverviewToneSchema.optional(),
  purpose: z.string().min(1).max(400),
}).strict()
export type ClinicalOverviewPlanItem = z.infer<typeof clinicalOverviewPlanItemSchema>

export const clinicalOverviewSchema = z.object({
  keyInfo: z.object({
    summary: z.string().min(1).max(1_200),
    missingInfo: z.string().max(600).optional(),
  }).strict().optional(),
  diagnosis: z.object({
    summary: z.string().min(1).max(800),
    items: z.array(clinicalOverviewDiagnosisItemSchema).max(8),
  }).strict().optional(),
  workup: z.object({
    goal: z.string().min(1).max(300),
    strategy: z.string().max(600).optional(),
    items: z.array(clinicalOverviewPlanItemSchema).max(12),
  }).strict().optional(),
  treatment: z.object({
    goal: z.string().min(1).max(300),
    strategy: z.string().max(600).optional(),
    items: z.array(clinicalOverviewPlanItemSchema).max(10),
  }).strict().optional(),
  updatedAt: z.string().min(1),
  roundNumber: z.number().int().positive().optional(),
}).strict()
export type ClinicalOverview = z.infer<typeof clinicalOverviewSchema>

export const agentSessionMessageSchema = z.object({
  id: z.string().min(1),
  entryId: z.number().int().positive().nullable(),
  role: z.enum(['user', 'assistant', 'system']),
  createdAt: z.string(),
  blocks: z.array(agentContentBlockSchema),
  stopReason: z.string().nullable(),
  errorMessage: z.string().nullable(),
  streaming: z.boolean(),
  model: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  ttftMs: z.number().int().nonnegative().nullable().optional(),
  tokensPerSecond: z.number().nonnegative().nullable().optional(),
  usage: modelCallUsageSchema.nullable().optional(),
  modelCallId: z.string().min(1).nullable().optional(),
  isCompactionSummary: z.boolean().optional(),
  isResetBoundary: z.boolean().optional(),
  triggerMeta: ambientTriggerMetaSchema.optional(),
  suggestedActions: z.array(ambientSuggestedActionSchema).optional(),
}).strict()
export type AgentSessionMessage = z.infer<typeof agentSessionMessageSchema>

export const agentQueuedInputSchema = z.object({
  submissionId: z.number().int().positive(),
  mode: z.enum(['steer', 'followUp']),
  content: z.string(),
}).strict()
export type AgentQueuedInput = z.infer<typeof agentQueuedInputSchema>

export const agentRetryStateSchema = z.object({
  attempt: z.number().int().positive(),
  retryAt: z.string(),
  error: z.string(),
  isRateLimited: z.boolean(),
}).strict()
export type AgentRetryState = z.infer<typeof agentRetryStateSchema>

export const agentCompactionStateSchema = z.object({
  active: z.boolean(),
  trigger: z.enum(['manual', 'threshold', 'overflow']).optional(),
  lastError: z.string().nullable().optional(),
}).strict()
export type AgentCompactionState = z.infer<typeof agentCompactionStateSchema>

export const agentSessionErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
}).strict()
export type AgentSessionError = z.infer<typeof agentSessionErrorSchema>

export const agentSessionCareSettingSchema = z.enum([
  'general',
  'outpatient',
  'inpatient',
])
export type AgentSessionCareSetting = z.infer<typeof agentSessionCareSettingSchema>

const INPATIENT_ROLE_CODES = new Set([
  'inpatient-doctor',
  'ward-nurse',
  'medical-records',
  'medical-insurance',
])

const DOCTOR_CLINICAL_ROLE_CODES = new Set([
  'outpatient-doctor',
  'inpatient-doctor',
])

/**
 * Classifies a session as default general chat vs. outpatient / inpatient clinical encounter.
 */
export function deriveAgentSessionCareSetting(scope: {
  encounterId: string | null
  roleCode: string
}): AgentSessionCareSetting {
  if (scope.encounterId === null) return 'general'
  if (INPATIENT_ROLE_CODES.has(scope.roleCode) || scope.encounterId.startsWith('adm-')) {
    return 'inpatient'
  }
  return 'outpatient'
}

/**
 * Resolves which clinician session roles the authenticated doctor can see together.
 * A doctor holding both outpatient-doctor and inpatient-doctor grants in `availableRoleCodes`
 * can view both outpatient and inpatient conversations in one unified history without
 * elevating permissions beyond their authenticated role grants.
 */
export function resolveAccessibleDoctorSessionRoles(
  actorRoleCode: string,
  availableRoleCodes: readonly string[],
): readonly string[] {
  if (!DOCTOR_CLINICAL_ROLE_CODES.has(actorRoleCode)) {
    return [actorRoleCode]
  }
  const roles = new Set<string>([actorRoleCode])
  for (const code of availableRoleCodes) {
    if (DOCTOR_CLINICAL_ROLE_CODES.has(code)) {
      roles.add(code)
    }
  }
  return Array.from(roles)
}

export const agentSessionSummarySchema = z.object({
  sessionId: z.string().min(1),
  conversationId: z.number().int().positive(),
  kind: agentSessionKindSchema,
  title: z.string().min(1).max(160),
  scope: agentSessionScopeSchema,
  careSetting: agentSessionCareSettingSchema.optional(),
  patientName: z.string().min(1).max(120).nullable().optional(),
  forkedFromSessionId: z.string().min(1).nullable(),
  forkedFromEntryId: z.number().int().positive().nullable().optional(),
  customInstructions: z.string().max(4_000).nullable().optional(),
  autoCompact: z.boolean().optional(),
  presentationEnabled: z.boolean().optional(),
  status: z.enum(['idle', 'running', 'error']),
  lastError: agentSessionErrorSchema.nullable(),
  messageCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type AgentSessionSummary = z.infer<typeof agentSessionSummarySchema>

export const agentApprovalDetailItemSchema = z.object({
  label: z.string().min(1),
  value: z.string().min(1),
  badge: z.string().min(1).nullable().optional(),
}).strict()
export type AgentApprovalDetailItem = z.infer<typeof agentApprovalDetailItemSchema>

export const agentPendingApprovalSchema = z.object({
  approvalId: z.string().min(1),
  taskId: z.number().int().positive(),
  callId: z.string().min(1),
  operationId: z.string().min(1),
  toolName: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  risk: z.enum(['write', 'high-risk-write']),
  details: z.array(agentApprovalDetailItemSchema).optional(),
  argumentsPreview: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
}).strict()
export type AgentPendingApproval = z.infer<typeof agentPendingApprovalSchema>

export const resolveAgentApprovalRequestSchema = z.object({
  approved: z.boolean(),
  reason: z.string().trim().max(500).optional(),
}).strict()
export type ResolveAgentApprovalRequest = z.infer<typeof resolveAgentApprovalRequestSchema>

export const agentUiBridgeActionSchema = z.enum([
  'scopedSnapshot',
  'navigate',
  'query',
  'stage',
  'act',
  'undoAgent',
])
export type AgentUiBridgeAction = z.infer<typeof agentUiBridgeActionSchema>

export const agentUiBridgeRequestSchema = z.object({
  requestId: z.string().min(1),
  taskId: z.number().int().positive(),
  callId: z.string().min(1),
  action: agentUiBridgeActionSchema,
  payloadJson: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
}).strict()
export type AgentUiBridgeRequest = z.infer<typeof agentUiBridgeRequestSchema>

export const submitAgentUiBridgeResultRequestSchema = z.object({
  ok: z.boolean(),
  resultJson: z.string().max(120_000).optional(),
  error: z.string().max(2_000).optional(),
}).strict()
export type SubmitAgentUiBridgeResultRequest = z.infer<typeof submitAgentUiBridgeResultRequestSchema>

export const agentDevReflectionCategorySchema = z.enum([
  'missing-field',
  'schema-friction',
  'version-conflict',
  'approval-fatigue',
  'slow-loop',
  'ui-bridge-mismatch',
  'prompt-gap',
  'tool-error',
])
export type AgentDevReflectionCategory = z.infer<typeof agentDevReflectionCategorySchema>

export const agentDevReflectionTelemetrySchema = z.object({
  turnToolCalls: z.number().int().nonnegative(),
  turnErrors: z.number().int().nonnegative(),
  turnApprovals: z.number().int().nonnegative(),
  turnDurationMs: z.number().int().nonnegative(),
  topErrorCode: z.string().nullable(),
}).strict()
export type AgentDevReflectionTelemetry = z.infer<typeof agentDevReflectionTelemetrySchema>

export const agentDevReflectionSchema = z.object({
  reflectionId: z.string().min(1),
  source: z.enum(['watchdog', 'agent-tool']),
  category: agentDevReflectionCategorySchema,
  title: z.string().min(1).max(160),
  symptom: z.string().min(1).max(1_000),
  rootCause: z.string().min(1).max(1_200),
  suggestedFix: z.string().min(1).max(1_200),
  affectedTools: z.array(z.string().min(1)).max(16),
  telemetry: agentDevReflectionTelemetrySchema,
  status: z.enum(['pending', 'saved', 'dismissed']),
  savedPath: z.string().nullable(),
  createdAt: z.string(),
}).strict()
export type AgentDevReflection = z.infer<typeof agentDevReflectionSchema>

export const resolveAgentDevReflectionRequestSchema = z.object({
  action: z.enum(['save', 'dismiss']),
}).strict()
export type ResolveAgentDevReflectionRequest = z.infer<typeof resolveAgentDevReflectionRequestSchema>

export const agentSessionDetailSchema = z.object({
  session: agentSessionSummarySchema,
  messages: z.array(agentSessionMessageSchema),
  canRetryLatest: z.boolean(),
  latestContextCall: modelCallSummarySchema.nullable().optional(),
  queuedInputs: z.array(agentQueuedInputSchema).optional(),
  retryState: agentRetryStateSchema.nullable().optional(),
  compactionState: agentCompactionStateSchema.optional(),
  pendingApprovals: z.array(agentPendingApprovalSchema).optional(),
  pendingUiRequests: z.array(agentUiBridgeRequestSchema).optional(),
  devReflections: z.array(agentDevReflectionSchema).optional(),
  pendingOpenArtifactWakes: z.array(openArtifactPendingWakeSchema).optional(),
  ambientState: ambientConsultationStateSchema.optional(),
  clinicalSuggestions: z.array(clinicalSuggestionItemSchema).optional(),
  clinicalOverview: clinicalOverviewSchema.nullable().optional(),
  mutationVersion: z.number().int().nonnegative().optional(),
}).strict()
export type AgentSessionDetail = z.infer<typeof agentSessionDetailSchema>

export const resolveClinicalSuggestionResponseSchema = z.object({
  suggestion: clinicalSuggestionItemSchema,
  detail: agentSessionDetailSchema,
}).strict()
export type ResolveClinicalSuggestionResponse = z.infer<typeof resolveClinicalSuggestionResponseSchema>

export const ambientClinicalMilestonePayloadSchema = z.object({
  kind: ambientClinicalMilestoneKindSchema,
  eventKey: z.string().min(1).max(200),
  summary: z.string().max(400).optional(),
}).strict()
export type AmbientClinicalMilestonePayload = z.infer<typeof ambientClinicalMilestonePayloadSchema>

export const triggerAmbientConsultationRequestSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  latestTurnSequence: z.number().int().positive().optional(),
  milestone: ambientClinicalMilestonePayloadSchema.optional(),
  humanEditedFields: z.array(ambientClinicalDocumentFieldKeySchema).max(12).optional(),
  unsavedFieldPreviews: z.record(z.string(), z.string().max(4_000)).optional(),
}).strict().refine(
  value => value.latestTurnSequence !== undefined || value.milestone !== undefined,
  { message: 'Either latestTurnSequence or milestone must be provided.' },
)
export type TriggerAmbientConsultationRequest = z.infer<typeof triggerAmbientConsultationRequestSchema>

export const triggerAmbientConsultationResponseSchema = z.object({
  outcome: z.enum([
    'submitted',
    'queued',
    'skipped_up_to_date',
    'skipped_completed',
    'skipped_busy_compacting',
  ]),
  lastProcessedTurnSequence: z.number().int().nonnegative(),
  detail: agentSessionDetailSchema,
}).strict()
export type TriggerAmbientConsultationResponse = z.infer<typeof triggerAmbientConsultationResponseSchema>

export const resolveAmbientFieldProvenanceRequestSchema = z.object({
  field: ambientClinicalDocumentFieldKeySchema,
  action: z.enum(['accept', 'revert', 'restore']),
}).strict()
export type ResolveAmbientFieldProvenanceRequest = z.infer<typeof resolveAmbientFieldProvenanceRequestSchema>

export const resolveAmbientFieldProvenanceResponseSchema = z.object({
  field: ambientClinicalDocumentFieldKeySchema,
  action: z.enum(['accept', 'revert', 'restore']),
  revertedValue: z.string().optional(),
  restoredValue: z.string().optional(),
  detail: agentSessionDetailSchema,
}).strict()
export type ResolveAmbientFieldProvenanceResponse = z.infer<typeof resolveAmbientFieldProvenanceResponseSchema>

export const resolveAgentDevReflectionResponseSchema = z.object({
  reflection: agentDevReflectionSchema,
  savedPath: z.string().nullable(),
  detail: agentSessionDetailSchema,
}).strict()
export type ResolveAgentDevReflectionResponse = z.infer<typeof resolveAgentDevReflectionResponseSchema>

export const agentDevReflectionSettingsSchema = z.object({
  enabled: z.boolean(),
  allowModelSelfReflection: z.boolean(),
  consecutiveErrorThreshold: z.number().int().min(2).max(15),
  maxTurnToolCalls: z.number().int().min(6).max(60),
  maxTurnDurationSec: z.number().int().min(15).max(600),
  minToolCallsForSlowTrigger: z.number().int().min(1).max(30),
  maxTurnApprovals: z.number().int().min(2).max(15),
  cooldownMinutes: z.number().int().min(0).max(120),
}).strict()
export type AgentDevReflectionSettings = z.infer<typeof agentDevReflectionSettingsSchema>

export const updateAgentDevReflectionSettingsRequestSchema = agentDevReflectionSettingsSchema.partial().strict()
export type UpdateAgentDevReflectionSettingsRequest = z.infer<typeof updateAgentDevReflectionSettingsRequestSchema>

export const agentDevReflectionListItemSchema = agentDevReflectionSchema.extend({
  sessionId: z.string().min(1),
  sessionTitle: z.string(),
  roleCode: z.string().min(1),
}).strict()
export type AgentDevReflectionListItem = z.infer<typeof agentDevReflectionListItemSchema>

export const listAgentDevReflectionsResponseSchema = z.object({
  settings: agentDevReflectionSettingsSchema,
  defaults: agentDevReflectionSettingsSchema,
  items: z.array(agentDevReflectionListItemSchema),
  total: z.number().int().nonnegative(),
  outputDir: z.string().min(1),
}).strict()
export type ListAgentDevReflectionsResponse = z.infer<typeof listAgentDevReflectionsResponseSchema>

export const listAgentSessionsResponseSchema = z.object({
  sessions: z.array(agentSessionSummarySchema),
}).strict()
export type ListAgentSessionsResponse = z.infer<typeof listAgentSessionsResponseSchema>

export const createAgentSessionRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  encounterId: z.string().min(1).nullable().optional(),
  caseId: z.string().min(1).nullable().optional(),
  patientId: z.string().min(1).nullable().optional(),
  patientName: z.string().trim().min(1).max(120).nullable().optional(),
  customInstructions: z.string().trim().max(4_000).nullable().optional(),
  autoCompact: z.boolean().optional(),
  presentationEnabled: z.boolean().optional(),
}).strict()
export type CreateAgentSessionRequest = z.infer<typeof createAgentSessionRequestSchema>

export const renameAgentSessionRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  customInstructions: z.string().trim().max(4_000).nullable().optional(),
  autoCompact: z.boolean().optional(),
  presentationEnabled: z.boolean().optional(),
}).strict()
export type RenameAgentSessionRequest = z.infer<typeof renameAgentSessionRequestSchema>

export const sendAgentMessageRequestSchema = z.object({
  content: z.string().trim().min(1).max(16_000),
  requestId: z.string().min(1).max(128).optional(),
  whenBusy: z.enum(['reject', 'steer', 'followUp']).optional(),
  focusedArtifact: focusedArtifactContextSchema.nullable().optional(),
}).strict()
export type SendAgentMessageRequest = z.infer<typeof sendAgentMessageRequestSchema>

export const compactAgentSessionRequestSchema = z.object({
  instructions: z.string().trim().max(2_000).optional(),
}).strict()
export type CompactAgentSessionRequest = z.infer<typeof compactAgentSessionRequestSchema>

export const resetAgentSessionRequestSchema = z.object({
  handoff: z.string().trim().max(4_000).optional(),
}).strict()
export type ResetAgentSessionRequest = z.infer<typeof resetAgentSessionRequestSchema>

export const sideChatHistoryTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(8_000),
}).strict()

export const sideChatRequestSchema = z.object({
  question: z.string().trim().min(1).max(8_000),
  quote: z.string().trim().max(4_000).optional(),
  history: z.array(sideChatHistoryTurnSchema).max(16).optional(),
  encounterId: z.string().min(1).nullable().optional(),
  caseId: z.string().min(1).nullable().optional(),
}).strict()
export type SideChatRequest = z.infer<typeof sideChatRequestSchema>

export const sideChatResponseSchema = z.object({
  answer: z.string(),
  thinking: z.string().optional(),
  model: z.string(),
  provider: z.string(),
  durationMs: z.number().int().nonnegative(),
  ttftMs: z.number().int().nonnegative().optional(),
}).strict()
export type SideChatResponse = z.infer<typeof sideChatResponseSchema>

export const clinicalEntityKindSchema = z.enum([
  'vitals',
  'consultation',
  'lab',
  'imaging',
  'exam',
  'pathology',
  'medications',
])
export type ClinicalEntityKind = z.infer<typeof clinicalEntityKindSchema>

export const clinicalEntityMentionSchema = z.object({
  id: z.string().min(1),
  kind: clinicalEntityKindSchema,
  label: z.string().min(1),
  summary: z.string(),
  detailText: z.string(),
}).strict()
export type ClinicalEntityMention = z.infer<typeof clinicalEntityMentionSchema>

export const clinicalEntitiesResponseSchema = z.object({
  encounterId: z.string().nullable(),
  caseId: z.string().nullable(),
  entities: z.array(clinicalEntityMentionSchema),
}).strict()
export type ClinicalEntitiesResponse = z.infer<typeof clinicalEntitiesResponseSchema>

export const clinicianMemoryStatusSchema = z.enum(['pending', 'approved', 'disabled', 'discarded'])
export type ClinicianMemoryStatus = z.infer<typeof clinicianMemoryStatusSchema>

export const clinicianMemoryItemSchema = z.object({
  id: z.string().min(1),
  content: z.string().min(1).max(600),
  status: clinicianMemoryStatusSchema,
  source: z.enum(['user', 'assistant']),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type ClinicianMemoryItem = z.infer<typeof clinicianMemoryItemSchema>

export const listClinicianMemoryResponseSchema = z.object({
  items: z.array(clinicianMemoryItemSchema),
}).strict()
export type ListClinicianMemoryResponse = z.infer<typeof listClinicianMemoryResponseSchema>

export const createClinicianMemoryRequestSchema = z.object({
  content: z.string().trim().min(1).max(600),
  status: z.enum(['pending', 'approved']).optional(),
}).strict()
export type CreateClinicianMemoryRequest = z.infer<typeof createClinicianMemoryRequestSchema>

export const updateClinicianMemoryRequestSchema = z.object({
  status: clinicianMemoryStatusSchema.optional(),
  content: z.string().trim().min(1).max(600).optional(),
}).strict()
export type UpdateClinicianMemoryRequest = z.infer<typeof updateClinicianMemoryRequestSchema>

export const sessionSearchMatchSchema = z.object({
  session: agentSessionSummarySchema,
  snippet: z.string(),
  matchedIn: z.enum(['title', 'message']),
}).strict()
export type SessionSearchMatch = z.infer<typeof sessionSearchMatchSchema>

export const searchAgentSessionsResponseSchema = z.object({
  query: z.string(),
  matches: z.array(sessionSearchMatchSchema),
}).strict()
export type SearchAgentSessionsResponse = z.infer<typeof searchAgentSessionsResponseSchema>

export const exportAgentSessionResponseSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string(),
  filename: z.string().min(1),
  markdown: z.string(),
}).strict()
export type ExportAgentSessionResponse = z.infer<typeof exportAgentSessionResponseSchema>

export const forkAgentSessionRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  atEntryId: z.number().int().positive().optional(),
}).strict()
export type ForkAgentSessionRequest = z.infer<typeof forkAgentSessionRequestSchema>

export const agentSessionStatusSchema = z.enum(['idle', 'running', 'error'])
export type AgentSessionStatus = z.infer<typeof agentSessionStatusSchema>

export const agentSessionSseSnapshotEventSchema = z.object({
  type: z.literal('snapshot'),
  seq: z.number().int().positive(),
  detail: agentSessionDetailSchema,
}).strict()
export type AgentSessionSseSnapshotEvent = z.infer<typeof agentSessionSseSnapshotEventSchema>

export const agentSessionSseLiveDeltaEventSchema = z.object({
  type: z.literal('live-delta'),
  seq: z.number().int().positive(),
  sessionId: z.string().min(1),
  status: agentSessionStatusSchema,
  lastError: agentSessionErrorSchema.nullable(),
  updatedAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  canRetryLatest: z.boolean(),
  liveMessage: agentSessionMessageSchema.nullable(),
  patchedMessages: z.array(agentSessionMessageSchema).optional(),
  queuedInputs: z.array(agentQueuedInputSchema).optional(),
  retryState: agentRetryStateSchema.nullable().optional(),
  compactionState: agentCompactionStateSchema.optional(),
}).strict()
export type AgentSessionSseLiveDeltaEvent = z.infer<typeof agentSessionSseLiveDeltaEventSchema>

export const agentSessionSseStatusPatchEventSchema = z.object({
  type: z.literal('status-patch'),
  seq: z.number().int().positive(),
  sessionId: z.string().min(1),
  session: agentSessionSummarySchema.optional(),
  canRetryLatest: z.boolean().optional(),
  latestContextCall: modelCallSummarySchema.nullable().optional(),
  queuedInputs: z.array(agentQueuedInputSchema).optional(),
  retryState: agentRetryStateSchema.nullable().optional(),
  compactionState: agentCompactionStateSchema.optional(),
  pendingApprovals: z.array(agentPendingApprovalSchema).optional(),
  pendingUiRequests: z.array(agentUiBridgeRequestSchema).optional(),
  devReflections: z.array(agentDevReflectionSchema).optional(),
  pendingOpenArtifactWakes: z.array(openArtifactPendingWakeSchema).optional(),
  ambientState: ambientConsultationStateSchema.optional(),
  clinicalSuggestions: z.array(clinicalSuggestionItemSchema).optional(),
  clinicalOverview: clinicalOverviewSchema.nullable().optional(),
  mutationVersion: z.number().int().nonnegative().optional(),
}).strict()
export type AgentSessionSseStatusPatchEvent = z.infer<typeof agentSessionSseStatusPatchEventSchema>

export const agentSessionSseEventSchema = z.discriminatedUnion('type', [
  agentSessionSseSnapshotEventSchema,
  agentSessionSseLiveDeltaEventSchema,
  agentSessionSseStatusPatchEventSchema,
  z.object({
    type: z.literal('heartbeat'),
    timestamp: z.string(),
  }).strict(),
  z.object({
    type: z.literal('error'),
    code: z.string().min(1),
    message: z.string().min(1),
  }).strict(),
])
export type AgentSessionSseEvent = z.infer<typeof agentSessionSseEventSchema>
