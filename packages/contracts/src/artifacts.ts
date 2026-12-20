import { z } from 'zod'
import { widgetFormatSchema } from './openui.ts'

export const WIDGET_RUNTIME_VERSION = 'cm-widget-rt-v1' as const
export const ARTIFACT_MAX_CONTENT_BYTES = 128 * 1024
export const ARTIFACT_MAX_TITLE_LENGTH = 160
export const ARTIFACT_MAX_SOURCES = 24
export const ARTIFACT_MAX_LANGUAGE_LENGTH = 32

export const artifactKindSchema = z.enum(['html', 'svg', 'markdown', 'code'])
export type ArtifactKind = z.infer<typeof artifactKindSchema>

export const artifactSourceKindSchema = z.enum([
  'lab',
  'vital',
  'imaging',
  'exam',
  'pathology',
  'medication',
  'diagnosis',
  'document',
  'drg',
  'guideline',
  'assumption',
  'other',
])
export type ArtifactSourceKind = z.infer<typeof artifactSourceKindSchema>

export const artifactSourceSchema = z.object({
  kind: artifactSourceKindSchema,
  label: z.string().trim().min(1).max(160),
  refId: z.string().trim().min(1).max(120).optional(),
  observedAt: z.string().trim().max(64).optional(),
  note: z.string().trim().max(300).optional(),
}).strict()
export type ArtifactSource = z.infer<typeof artifactSourceSchema>

export const artifactSourcesArraySchema = z.array(artifactSourceSchema).max(ARTIFACT_MAX_SOURCES)

export const artifactIdSchema = z.string().regex(/^art_[0-9a-zA-Z_-]{8,48}$/)
export const artifactVersionIdSchema = z.string().regex(/^artv_[0-9a-zA-Z_-]{8,64}$/)

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

export const boundedArtifactContentSchema = z.string().min(1).refine(
  value => utf8ByteLength(value) <= ARTIFACT_MAX_CONTENT_BYTES,
  { message: `Artifact content must not exceed ${ARTIFACT_MAX_CONTENT_BYTES} bytes UTF-8` },
)

export const artifactSummarySchema = z.object({
  artifactId: artifactIdSchema,
  workspaceId: z.string().min(1),
  epoch: z.string().min(1),
  roleCode: z.string().min(1),
  actorId: z.string().min(1),
  encounterId: z.string().min(1).nullable(),
  caseId: z.string().min(1).nullable(),
  patientId: z.string().min(1).nullable(),
  originatingSessionId: z.string().min(1),
  originatingCallId: z.string().min(1).nullable(),
  kind: artifactKindSchema,
  title: z.string().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
  currentVersionId: artifactVersionIdSchema,
  currentRevision: z.number().int().positive(),
  runtimeVersion: z.string().min(1),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type ArtifactSummary = z.infer<typeof artifactSummarySchema>

export const artifactVersionSummarySchema = z.object({
  versionId: artifactVersionIdSchema,
  artifactId: artifactIdSchema,
  revision: z.number().int().positive(),
  parentVersionId: artifactVersionIdSchema.nullable(),
  restoredFromVersionId: artifactVersionIdSchema.nullable(),
  title: z.string().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
  language: z.string().min(1).max(ARTIFACT_MAX_LANGUAGE_LENGTH).nullable(),
  runtimeVersion: z.string().min(1),
  sources: artifactSourcesArraySchema,
  contentHash: z.string().min(1),
  contentBytes: z.number().int().nonnegative(),
  actorId: z.string().min(1),
  sourceSessionId: z.string().min(1).nullable(),
  createdAt: z.string(),
}).strict()
export type ArtifactVersionSummary = z.infer<typeof artifactVersionSummarySchema>

export const artifactVersionDetailSchema = artifactVersionSummarySchema.extend({
  content: z.string(),
}).strict()
export type ArtifactVersionDetail = z.infer<typeof artifactVersionDetailSchema>

export const listArtifactsResponseSchema = z.object({
  items: z.array(artifactSummarySchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
}).strict()
export type ListArtifactsResponse = z.infer<typeof listArtifactsResponseSchema>

export const getArtifactDetailResponseSchema = z.object({
  artifact: artifactSummarySchema,
  latestVersion: artifactVersionDetailSchema,
}).strict()
export type GetArtifactDetailResponse = z.infer<typeof getArtifactDetailResponseSchema>

export const listArtifactVersionsResponseSchema = z.object({
  artifactId: artifactIdSchema,
  versions: z.array(artifactVersionSummarySchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
}).strict()
export type ListArtifactVersionsResponse = z.infer<typeof listArtifactVersionsResponseSchema>

export const getArtifactVersionResponseSchema = z.object({
  artifact: artifactSummarySchema,
  version: artifactVersionDetailSchema,
}).strict()
export type GetArtifactVersionResponse = z.infer<typeof getArtifactVersionResponseSchema>

export const promoteWidgetToArtifactRequestSchema = z.object({
  sessionId: z.string().min(1).max(128),
  callId: z.string().min(1).max(160),
  title: z.string().trim().min(1).max(ARTIFACT_MAX_TITLE_LENGTH).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
}).strict()
export type PromoteWidgetToArtifactRequest = z.infer<typeof promoteWidgetToArtifactRequestSchema>

export const restoreArtifactVersionRequestSchema = z.object({
  expectedVersionId: artifactVersionIdSchema,
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
}).strict()
export type RestoreArtifactVersionRequest = z.infer<typeof restoreArtifactVersionRequestSchema>

export const artifactMutationResponseSchema = z.object({
  artifact: artifactSummarySchema,
  version: artifactVersionDetailSchema,
  replayed: z.boolean(),
}).strict()
export type ArtifactMutationResponse = z.infer<typeof artifactMutationResponseSchema>

export const widgetContentResponseSchema = z.object({
  sessionId: z.string().min(1),
  callId: z.string().min(1),
  format: widgetFormatSchema.optional(),
  title: z.string().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
  html: z.string(),
  program: z.string().optional(),
  libraryVersion: z.string().min(1).optional(),
  sources: artifactSourcesArraySchema,
  runtimeVersion: z.string().min(1),
  contentBytes: z.number().int().nonnegative(),
  status: z.enum(['ready', 'error', 'cancelled']),
}).strict()
export type WidgetContentResponse = z.infer<typeof widgetContentResponseSchema>

export const focusedArtifactContextSchema = z.object({
  artifactId: artifactIdSchema,
  versionId: artifactVersionIdSchema,
  title: z.string().trim().min(1).max(ARTIFACT_MAX_TITLE_LENGTH).optional(),
}).strict()
export type FocusedArtifactContext = z.infer<typeof focusedArtifactContextSchema>

export const uiGuidelineModuleSchema = z.enum([
  'chart',
  'timeline',
  'interactive',
  'document',
  'page',
  'openui',
])
export type UiGuidelineModule = z.infer<typeof uiGuidelineModuleSchema>
