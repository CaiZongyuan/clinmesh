import { z } from 'zod'
import {
  contextEventSummarySchema,
  modelCallDetailSchema,
  modelCallSummarySchema,
} from './agent-sessions.ts'

export const previsitMonitorSessionKindSchema = z.enum(['formal', 'trial'])
export type PrevisitMonitorSessionKind = z.infer<typeof previsitMonitorSessionKindSchema>

export const previsitMonitorSessionStatusSchema = z.enum([
  'active',
  'handed-off',
  'trial-active',
  'trial-submitted',
])
export type PrevisitMonitorSessionStatus = z.infer<typeof previsitMonitorSessionStatusSchema>

export const previsitMonitorSessionSummarySchema = z.strictObject({
  sessionId: z.string().min(1).max(200),
  kind: previsitMonitorSessionKindSchema,
  status: previsitMonitorSessionStatusSchema,
  title: z.string().min(1).max(240),
  departmentName: z.string().min(1).max(160).nullable(),
  patientLabel: z.string().min(1).max(160).nullable(),
  visitDate: z.string().min(1).max(32),
  visitId: z.string().min(1).max(200).nullable(),
  caseId: z.string().min(1).max(200).nullable(),
  slotNumber: z.number().int().positive().nullable(),
  rounds: z.number().int().nonnegative(),
  factCount: z.number().int().nonnegative(),
  organized: z.boolean(),
  hasTrace: z.boolean(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  snippet: z.string().max(400).nullable().optional(),
})
export type PrevisitMonitorSessionSummary = z.infer<typeof previsitMonitorSessionSummarySchema>

export const previsitMonitorSessionListResponseSchema = z.strictObject({
  sessions: z.array(previsitMonitorSessionSummarySchema),
  total: z.number().int().nonnegative(),
})
export type PrevisitMonitorSessionListResponse = z.infer<typeof previsitMonitorSessionListResponseSchema>

export const previsitMonitorTokenUsageSchema = z.strictObject({
  captured: z.boolean(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
  source: z.enum(['provider', 'estimated', 'simulated', 'not-captured']),
})
export type PrevisitMonitorTokenUsage = z.infer<typeof previsitMonitorTokenUsageSchema>

export const previsitMonitorToolResultSummarySchema = z.strictObject({
  toolName: z.string().min(1).max(128),
  ok: z.boolean(),
  summary: z.string().max(500),
})
export type PrevisitMonitorToolResultSummary = z.infer<typeof previsitMonitorToolResultSummarySchema>

export const previsitMonitorFactChangeSchema = z.strictObject({
  factId: z.string().min(1).max(160),
  concept: z.string().min(1).max(160),
  conceptName: z.string().min(1).max(120).nullable(),
  subject: z.string().min(1).max(64),
  status: z.enum(['present', 'absent', 'unknown', 'not-asked']),
  version: z.number().int().nonnegative(),
  time: z.string().max(240).nullable(),
  quote: z.string().max(1000).nullable(),
})
export type PrevisitMonitorFactChange = z.infer<typeof previsitMonitorFactChangeSchema>

export const previsitMonitorAttachmentSummarySchema = z.strictObject({
  documentId: z.string().min(1).max(200),
  mediaType: z.string().min(1).max(120),
  status: z.string().min(1).max(64),
  sizeBytes: z.number().int().nonnegative(),
})
export type PrevisitMonitorAttachmentSummary = z.infer<typeof previsitMonitorAttachmentSummarySchema>

export const previsitMonitorAuthorizedContextSchema = z.strictObject({
  captured: z.boolean(),
  registrationSummary: z.string().max(500).nullable(),
  authorizedRecordCount: z.number().int().nonnegative().nullable(),
  authorizedRecordLabels: z.array(z.string().max(240)),
  attachmentSummaries: z.array(previsitMonitorAttachmentSummarySchema),
  note: z.string().max(500).nullable(),
})
export type PrevisitMonitorAuthorizedContext = z.infer<typeof previsitMonitorAuthorizedContextSchema>

export const previsitMonitorTurnSchema = z.strictObject({
  turnIndex: z.number().int().positive(),
  callId: z.string().min(1).max(200).nullable(),
  at: z.string().min(1),
  patientText: z.string(),
  assistantReply: z.string(),
  mode: z.enum(['model', 'raw']),
  guides: z.array(z.string()),
  widgetKind: z.string().max(120).nullable(),
  skills: z.array(z.string().max(120)).nullable(),
  toolsUsed: z.array(z.string().max(120)).nullable(),
  toolResults: z.array(previsitMonitorToolResultSummarySchema).nullable(),
  factChanges: z.array(previsitMonitorFactChangeSchema),
  provider: z.string().max(120).nullable(),
  model: z.string().max(160).nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  usage: previsitMonitorTokenUsageSchema,
  fallbackReason: z.string().max(240).nullable(),
  rejectionReasons: z.array(z.string().max(120)),
  stepsUsed: z.number().int().nonnegative().nullable(),
  toolCallsUsed: z.number().int().nonnegative().nullable(),
})
export type PrevisitMonitorTurn = z.infer<typeof previsitMonitorTurnSchema>

export const previsitMonitorSupplementSchema = z.strictObject({
  supplementId: z.string().min(1).max(200),
  author: z.enum(['patient', 'family']),
  source: z.enum(['patient-text', 'patient-voice']),
  text: z.string(),
  at: z.string().min(1),
})
export type PrevisitMonitorSupplement = z.infer<typeof previsitMonitorSupplementSchema>

export const previsitMonitorSessionDetailSchema = z.strictObject({
  session: previsitMonitorSessionSummarySchema,
  readOnly: z.literal(true),
  chiefComplaint: z.string().max(240).nullable(),
  summary: z.string().max(2000).nullable(),
  authorizedContext: previsitMonitorAuthorizedContextSchema,
  turns: z.array(previsitMonitorTurnSchema),
  supplements: z.array(previsitMonitorSupplementSchema),
  factsVersion: z.number().int().nonnegative(),
  facts: z.array(previsitMonitorFactChangeSchema),
  totalUsage: previsitMonitorTokenUsageSchema,
  totalDurationMs: z.number().int().nonnegative().nullable(),
  calls: z.array(modelCallSummarySchema),
})
export type PrevisitMonitorSessionDetail = z.infer<typeof previsitMonitorSessionDetailSchema>

export const previsitMonitorContextResponseSchema = z.strictObject({
  sessionId: z.string().min(1).max(200),
  readOnly: z.literal(true),
  captured: z.boolean(),
  defaultContextWindow: z.number().int().positive(),
  modelCalls: z.array(modelCallSummarySchema),
  contextEvents: z.array(contextEventSummarySchema),
  latestCall: modelCallSummarySchema.nullable(),
  selectedCallDetail: modelCallDetailSchema.nullable(),
})
export type PrevisitMonitorContextResponse = z.infer<typeof previsitMonitorContextResponseSchema>

export const previsitServiceCapabilitySchema = z.enum(['intake', 'vision', 'stt', 'tts'])
export type PrevisitServiceCapability = z.infer<typeof previsitServiceCapabilitySchema>

export const previsitServiceModelModeSchema = z.enum(['inherit', 'custom'])
export type PrevisitServiceModelMode = z.infer<typeof previsitServiceModelModeSchema>

export const previsitServiceProviderSchema = z.enum([
  'openai-compatible',
  'anthropic',
  'gemini',
  'bailian',
  'funasr',
  'cosyvoice',
  'mock',
])
export type PrevisitServiceProvider = z.infer<typeof previsitServiceProviderSchema>

export const previsitServiceEffectiveSourceSchema = z.enum([
  'custom',
  'inherited-server-default',
  'inherited-voice-default',
  'inherited-mock',
  'unconfigured',
])
export type PrevisitServiceEffectiveSource = z.infer<typeof previsitServiceEffectiveSourceSchema>

export const previsitServiceModelEntrySchema = z.strictObject({
  capability: previsitServiceCapabilitySchema,
  mode: previsitServiceModelModeSchema,
  provider: previsitServiceProviderSchema.nullable(),
  modelId: z.string().min(1).max(160).nullable(),
  baseUrl: z.string().min(1).max(500).nullable(),
  hasApiKey: z.boolean(),
  apiKeyPreview: z.string().max(32).nullable(),
  updatedAt: z.string().min(1).nullable(),
})
export type PrevisitServiceModelEntry = z.infer<typeof previsitServiceModelEntrySchema>

export const previsitResolvedServiceModelSchema = z.strictObject({
  capability: previsitServiceCapabilitySchema,
  mode: previsitServiceModelModeSchema,
  effectiveSource: previsitServiceEffectiveSourceSchema,
  effectiveProvider: z.string().min(1).max(120).nullable(),
  effectiveModelId: z.string().min(1).max(160).nullable(),
  effectiveBaseUrlHost: z.string().min(1).max(255).nullable(),
  credentialConfigured: z.boolean(),
  available: z.boolean(),
})
export type PrevisitResolvedServiceModel = z.infer<typeof previsitResolvedServiceModelSchema>

export const previsitServiceModelsResponseSchema = z.strictObject({
  workspaceId: z.string().min(1).max(128),
  version: z.number().int().nonnegative(),
  updatedAt: z.string().min(1).nullable(),
  services: z.strictObject({
    intake: previsitServiceModelEntrySchema,
    vision: previsitServiceModelEntrySchema,
    stt: previsitServiceModelEntrySchema,
    tts: previsitServiceModelEntrySchema,
  }),
  effective: z.strictObject({
    intake: previsitResolvedServiceModelSchema,
    vision: previsitResolvedServiceModelSchema,
    stt: previsitResolvedServiceModelSchema,
    tts: previsitResolvedServiceModelSchema,
  }),
})
export type PrevisitServiceModelsResponse = z.infer<typeof previsitServiceModelsResponseSchema>

export const previsitServiceModelPatchEntrySchema = z.strictObject({
  mode: previsitServiceModelModeSchema,
  provider: previsitServiceProviderSchema.nullable().optional(),
  modelId: z.string().trim().min(1).max(160).nullable().optional(),
  baseUrl: z.string().trim().min(1).max(500).nullable().optional(),
  apiKey: z.string().trim().min(1).max(2048).nullable().optional(),
  clearApiKey: z.boolean().optional(),
})
export type PrevisitServiceModelPatchEntry = z.infer<typeof previsitServiceModelPatchEntrySchema>

export const updatePrevisitServiceModelsRequestSchema = z.strictObject({
  services: z.strictObject({
    intake: previsitServiceModelPatchEntrySchema.optional(),
    vision: previsitServiceModelPatchEntrySchema.optional(),
    stt: previsitServiceModelPatchEntrySchema.optional(),
    tts: previsitServiceModelPatchEntrySchema.optional(),
  }).refine(value => (
    value.intake !== undefined
    || value.vision !== undefined
    || value.stt !== undefined
    || value.tts !== undefined
  ), 'At least one previsit service capability must be provided'),
})
export type UpdatePrevisitServiceModelsRequest = z.infer<typeof updatePrevisitServiceModelsRequestSchema>

export const validatePrevisitServiceModelRequestSchema = z.strictObject({
  capability: previsitServiceCapabilitySchema,
  override: previsitServiceModelPatchEntrySchema.optional(),
})
export type ValidatePrevisitServiceModelRequest = z.infer<typeof validatePrevisitServiceModelRequestSchema>

export const validatePrevisitServiceModelResponseSchema = z.strictObject({
  ok: z.boolean(),
  capability: previsitServiceCapabilitySchema,
  mode: previsitServiceModelModeSchema,
  effectiveSource: previsitServiceEffectiveSourceSchema,
  effectiveProvider: z.string().min(1).max(120).nullable(),
  effectiveModelId: z.string().min(1).max(160).nullable(),
  effectiveBaseUrlHost: z.string().min(1).max(255).nullable(),
  latencyMs: z.number().int().nonnegative(),
  verifiedBy: z.enum(['controlled-provider', 'mock-provider', 'voice-service', 'unconfigured']),
  message: z.string().max(500),
  errorCode: z.string().max(120).nullable(),
})
export type ValidatePrevisitServiceModelResponse = z.infer<typeof validatePrevisitServiceModelResponseSchema>
