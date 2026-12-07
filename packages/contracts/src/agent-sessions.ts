import { z } from 'zod'
import { analyticsEngineKindSchema, explorerGeneratedViewSpecSchema } from './analytics.ts'
import {
  ARTIFACT_MAX_TITLE_LENGTH,
  artifactKindSchema,
  artifactSourcesArraySchema,
  focusedArtifactContextSchema,
} from './artifacts.ts'
import { openArtifactPendingWakeSchema } from './open-artifact.ts'
import { genUiModeSchema, widgetFormatSchema } from './openui.ts'
import { providerEgressZoneSchema } from './data-policy.ts'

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
  serverDefaultEgressZone: providerEgressZoneSchema.nullable().optional(),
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
  supportsImageInput: z.boolean().optional(),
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
  egressZone: providerEgressZoneSchema.optional(),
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

export const AGENT_ATTACHMENT_LIMITS = {
  maxFilesPerMessage: 6,
  maxImageBytes: 10 * 1024 * 1024,
  maxDocumentBytes: 15 * 1024 * 1024,
  maxExtractedCharsPerFile: 60_000,
  maxExtractedCharsPerMessage: 120_000,
} as const

export const AGENT_ATTACHMENT_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

export const AGENT_ATTACHMENT_ACCEPT = [
  ...AGENT_ATTACHMENT_IMAGE_MIME_TYPES,
  '.pdf',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.md',
  '.markdown',
  '.txt',
  '.xml',
  '.yaml',
  '.yml',
  '.hl7',
  '.fhir',
  '.log',
  '.sql',
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
].join(',')

export const agentAttachmentKindSchema = z.enum([
  'image',
  'document',
  'table',
  'text',
])
export type AgentAttachmentKind = z.infer<typeof agentAttachmentKindSchema>

export const agentAttachmentSchema = z.object({
  attachmentId: z.string().min(1).max(128),
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative(),
  kind: agentAttachmentKindSchema,
  url: z.string().min(1).max(512),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  pageCount: z.number().int().positive().optional(),
  rowCount: z.number().int().nonnegative().optional(),
  columnCount: z.number().int().nonnegative().optional(),
  extractedChars: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  previewSnippet: z.string().max(320).optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type AgentAttachment = z.infer<typeof agentAttachmentSchema>

export const uploadAgentAttachmentResponseSchema = z.object({
  attachment: agentAttachmentSchema,
}).strict()
export type UploadAgentAttachmentResponse = z.infer<typeof uploadAgentAttachmentResponseSchema>

export const agentContentBlockSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('attachment'),
    attachmentId: z.string().min(1).max(128),
    name: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(128),
    sizeBytes: z.number().int().nonnegative(),
    kind: agentAttachmentKindSchema,
    url: z.string().min(1).max(512),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    pageCount: z.number().int().positive().optional(),
    rowCount: z.number().int().nonnegative().optional(),
    columnCount: z.number().int().nonnegative().optional(),
    truncated: z.boolean().optional(),
  }).strict(),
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
    format: widgetFormatSchema.optional(),
    title: z.string().max(ARTIFACT_MAX_TITLE_LENGTH),
    status: z.enum(['streaming', 'ready', 'error', 'cancelled']),
    runtimeVersion: z.string().min(1),
    libraryVersion: z.string().min(1).optional(),
    revision: z.number().int().nonnegative(),
    previewHtml: z.string().optional(),
    previewProgram: z.string().optional(),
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
  genUiMode: genUiModeSchema.optional(),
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

export const platformSpaceIdSchema = z.enum([
  'clinical',
  'chat',
  'agents',
  'research',
  'apps',
  'data',
  'settings',
])
export type PlatformSpaceId = z.infer<typeof platformSpaceIdSchema>

export const platformExperienceModeSchema = z.enum(['clinical', 'advanced'])
export type PlatformExperienceMode = z.infer<typeof platformExperienceModeSchema>

export const platformViewTabSchema = z.object({
  value: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(80),
  active: z.boolean(),
}).strict()
export type PlatformViewTab = z.infer<typeof platformViewTabSchema>

/**
 * Strict allowlist of non-sensitive active workspace entity references.
 * Never carries credentials, `[data-agent-secret]`, `[data-agent-hidden]`, or hidden Case Truth.
 */
export const platformViewEntitiesSchema = z.object({
  clinicalSection: z.string().trim().min(1).max(64).optional(),
  encounterId: z.string().trim().min(1).max(128).nullable().optional(),
  caseId: z.string().trim().min(1).max(128).nullable().optional(),
  patientId: z.string().trim().min(1).max(128).nullable().optional(),
  datasetKey: z.string().trim().min(1).max(256).nullable().optional(),
  inspectorSection: z.enum(['sample', 'schema', 'lineage', 'governance']).optional(),
  explorerEngine: analyticsEngineKindSchema.optional(),
  researchSection: z.enum(['intelligence', 'cohort']).optional(),
  projectId: z.string().trim().min(1).max(128).nullable().optional(),
  experimentId: z.string().trim().min(1).max(128).nullable().optional(),
  articleId: z.string().trim().min(1).max(256).nullable().optional(),
  articleTitle: z.string().trim().min(1).max(160).nullable().optional(),
  appRouteMode: z.enum(['gallery', 'host', 'studio']).optional(),
  appId: z.string().trim().min(1).max(128).nullable().optional(),
  appPageId: z.string().trim().min(1).max(128).nullable().optional(),
  studioTab: z.enum(['manifest', 'tsx', 'builder', 'health', 'versions']).optional(),
  agentSpaceTab: z.enum(['profiles', 'artifacts', 'open-artifact', 'memory', 'skills']).optional(),
  settingsSection: z.string().trim().min(1).max(64).optional(),
  settingsAnchor: z.string().trim().min(1).max(80).nullable().optional(),
}).strict()
export type PlatformViewEntities = z.infer<typeof platformViewEntitiesSchema>

export const platformViewContextSchema = z.object({
  space: platformSpaceIdSchema,
  path: z.string().trim().min(1).max(256).regex(/^\/[A-Za-z0-9/._-]*$/),
  sectionKey: z.string().trim().min(1).max(64),
  activeTab: z.string().trim().min(1).max(80).nullable().optional(),
  availableTabs: z.array(platformViewTabSchema).max(24).optional(),
  experienceMode: platformExperienceModeSchema,
  entities: platformViewEntitiesSchema,
  updatedAt: z.string().max(64).optional(),
}).strict()
export type PlatformViewContext = z.infer<typeof platformViewContextSchema>

export const uiOpenSpaceDataTargetSchema = z.object({
  datasetKey: z.string().trim().min(1).max(256).optional(),
  tab: z.enum(['overview', 'explorer', 'quality-jobs', 'clinical-exports', 'sources', 'virtual-patients']).optional(),
  inspectorSection: z.enum(['sample', 'schema', 'lineage', 'governance']).optional(),
  explorerEngine: analyticsEngineKindSchema.optional(),
  explorerViewSpec: explorerGeneratedViewSpecSchema.optional(),
}).strict()
export type UiOpenSpaceDataTarget = z.infer<typeof uiOpenSpaceDataTargetSchema>

export const uiOpenSpaceResearchTargetSchema = z.object({
  section: z.enum(['intelligence', 'cohort']).optional(),
  tab: z.enum(['today', 'following', 'library', 'evidence-wiki', 'projects']).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  searchQuery: z.string().trim().min(1).max(200).optional(),
  studySeed: z.object({
    datasetKey: z.string().trim().min(1).max(256).optional(),
    datasetTitle: z.string().trim().min(1).max(160).optional(),
    assetId: z.string().trim().min(1).max(128).optional(),
    assetVersion: z.string().trim().min(1).max(64).optional(),
    articleTitle: z.string().trim().min(1).max(160).optional(),
    articleSummary: z.string().trim().min(1).max(300).optional(),
    articleDoi: z.string().trim().min(1).max(128).optional(),
  }).strict().optional(),
}).strict()
export type UiOpenSpaceResearchTarget = z.infer<typeof uiOpenSpaceResearchTargetSchema>

export const uiOpenSpaceAppsTargetSchema = z.object({
  mode: z.enum(['gallery', 'host', 'studio']).optional(),
  appId: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/).optional(),
  pageId: z.string().trim().min(1).max(128).optional(),
  studioTab: z.enum(['manifest', 'tsx', 'builder', 'health', 'versions']).optional(),
}).strict()
export type UiOpenSpaceAppsTarget = z.infer<typeof uiOpenSpaceAppsTargetSchema>

export const uiOpenSpaceSettingsTargetSchema = z.object({
  section: z.enum([
    'settingsGeneral',
    'settingsShortcuts',
    'modelsProvider',
    'searchSources',
    'remindersAndBriefs',
    'modelUsage',
    'modulesAndPacks',
    'artifactRemotes',
    'uiComponents',
    'devReflections',
    'openArtifactStudio',
  ]).optional(),
  anchor: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/).optional(),
}).strict()
export type UiOpenSpaceSettingsTarget = z.infer<typeof uiOpenSpaceSettingsTargetSchema>

export const uiOpenSpacePayloadSchema = z.object({
  space: platformSpaceIdSchema.optional(),
  path: z.string().trim().min(1).max(256).optional(),
  tab: z.string().trim().min(1).max(80).optional(),
  dataStudioTarget: uiOpenSpaceDataTargetSchema.optional(),
  researchTarget: uiOpenSpaceResearchTargetSchema.optional(),
  appsTarget: uiOpenSpaceAppsTargetSchema.optional(),
  settingsTarget: uiOpenSpaceSettingsTargetSchema.optional(),
  openAssistantDrawer: z.boolean().optional(),
}).strict().superRefine((val, ctx) => {
  if (val.space === undefined && val.path === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: '必须指定 space 或 path 中的至少一项。',
    })
  }
})
export type UiOpenSpacePayload = z.infer<typeof uiOpenSpacePayloadSchema>

export const agentUiBridgeActionSchema = z.enum([
  'getPlatformState',
  'openSpace',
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
  mutationVersion: z.number().int().nonnegative().optional(),
}).strict()
export type AgentSessionDetail = z.infer<typeof agentSessionDetailSchema>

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
  genUiMode: genUiModeSchema.optional(),
}).strict()
export type CreateAgentSessionRequest = z.infer<typeof createAgentSessionRequestSchema>

export const renameAgentSessionRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  customInstructions: z.string().trim().max(4_000).nullable().optional(),
  autoCompact: z.boolean().optional(),
  presentationEnabled: z.boolean().optional(),
  genUiMode: genUiModeSchema.optional(),
}).strict()
export type RenameAgentSessionRequest = z.infer<typeof renameAgentSessionRequestSchema>

export const sendAgentMessageRequestSchema = z.object({
  content: z.string().trim().max(16_000),
  attachmentIds: z.array(z.string().trim().min(1).max(128)).max(AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage).optional(),
  requestId: z.string().min(1).max(128).optional(),
  whenBusy: z.enum(['reject', 'steer', 'followUp']).optional(),
  focusedArtifact: focusedArtifactContextSchema.nullable().optional(),
  referencedAssetIds: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
  platformView: platformViewContextSchema.nullable().optional(),
}).strict().superRefine((val, ctx) => {
  if (val.content.length === 0 && (val.attachmentIds === undefined || val.attachmentIds.length === 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['content'],
      message: '请填写消息内容或至少附带一个图片/文件附件。',
    })
  }
})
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
  referencedAssetIds: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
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
