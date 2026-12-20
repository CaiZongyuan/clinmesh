import { z } from 'zod'

export const OPEN_ARTIFACT_HARNESS_NAME = 'clinmesh' as const

export const openArtifactDaemonStateSchema = z.enum([
  'disabled',
  'stopped',
  'connecting',
  'connected',
  'error',
])
export type OpenArtifactDaemonState = z.infer<typeof openArtifactDaemonStateSchema>

export const openArtifactConfigSchema = z.object({
  enabled: z.boolean(),
  autoStart: z.boolean(),
  allowRemoteTypes: z.boolean(),
  allowInClinicalDrawer: z.boolean(),
}).strict()
export type OpenArtifactConfig = z.infer<typeof openArtifactConfigSchema>

export const updateOpenArtifactConfigRequestSchema = openArtifactConfigSchema.partial().strict()
export type UpdateOpenArtifactConfigRequest = z.infer<typeof updateOpenArtifactConfigRequestSchema>

export const openArtifactTypeInfoSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  remote: z.boolean().default(false),
  commandText: z.string().optional(),
  starterPrompt: z.string().optional(),
}).strict()
export type OpenArtifactTypeInfo = z.infer<typeof openArtifactTypeInfoSchema>

export const openArtifactSummarySchema = z.object({
  id: z.string().min(1),
  url: z.string().min(1),
  viewUrl: z.string().nullable(),
  publicUrl: z.string().nullable(),
  title: z.string().min(1),
  type: z.string().min(1),
  sessionId: z.string().nullable(),
  ownedByClinMesh: z.boolean(),
  pinned: z.boolean(),
  hasThumbnail: z.boolean(),
  thumbnailStamp: z.string().nullable(),
  updatedAt: z.string().nullable(),
}).strict()
export type OpenArtifactSummary = z.infer<typeof openArtifactSummarySchema>

export const openArtifactStatusResponseSchema = z.object({
  config: openArtifactConfigSchema,
  defaults: openArtifactConfigSchema,
  runtimeAvailable: z.boolean(),
  runtimeVersion: z.string().nullable(),
  daemonState: openArtifactDaemonStateSchema,
  daemonUrl: z.string().nullable(),
  daemonError: z.string().nullable(),
  workspaceDir: z.string().min(1),
  embedOrigins: z.array(z.string().min(1)),
  types: z.array(openArtifactTypeInfoSchema),
  artifacts: z.array(openArtifactSummarySchema),
}).strict()
export type OpenArtifactStatusResponse = z.infer<typeof openArtifactStatusResponseSchema>

export const openArtifactListResponseSchema = z.object({
  types: z.array(openArtifactTypeInfoSchema),
  artifacts: z.array(openArtifactSummarySchema),
  embedOrigins: z.array(z.string().min(1)),
}).strict()
export type OpenArtifactListResponse = z.infer<typeof openArtifactListResponseSchema>

export const openArtifactOpenResponseSchema = z.object({
  artifact: openArtifactSummarySchema,
  viewUrl: z.string().min(1),
  embedOrigins: z.array(z.string().min(1)),
}).strict()
export type OpenArtifactOpenResponse = z.infer<typeof openArtifactOpenResponseSchema>

export const updateOpenArtifactMetadataRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  pinned: z.boolean().optional(),
}).strict()
export type UpdateOpenArtifactMetadataRequest = z.infer<typeof updateOpenArtifactMetadataRequestSchema>

export const openArtifactDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  id: z.string().min(1),
}).strict()
export type OpenArtifactDeleteResponse = z.infer<typeof openArtifactDeleteResponseSchema>

export const openArtifactHostOpenEventSchema = z.object({
  type: z.literal('host-open'),
  sessionId: z.string().nullable(),
  artifactId: z.string().min(1),
  url: z.string().min(1),
  viewUrl: z.string().min(1),
  title: z.string(),
  artifactType: z.string().nullable(),
  embedOrigins: z.array(z.string().min(1)),
  openedAt: z.string(),
}).strict()
export type OpenArtifactHostOpenEvent = z.infer<typeof openArtifactHostOpenEventSchema>

export const openArtifactSseEventSchema = z.discriminatedUnion('type', [
  openArtifactHostOpenEventSchema,
  z.object({
    type: z.literal('artifact-changed'),
    change: z.enum(['created', 'updated', 'removed']),
    sessionId: z.string().nullable(),
    artifactId: z.string().min(1),
    url: z.string().min(1),
    title: z.string().nullable(),
    artifactType: z.string().nullable(),
    updatedAt: z.string(),
  }).strict(),
  z.object({
    type: z.literal('state'),
    daemonState: openArtifactDaemonStateSchema,
    daemonUrl: z.string().nullable(),
    daemonError: z.string().nullable(),
    embedOrigins: z.array(z.string().min(1)),
  }).strict(),
])
export type OpenArtifactSseEvent = z.infer<typeof openArtifactSseEventSchema>

export const openArtifactPendingWakeSchema = z.object({
  wakeId: z.string().min(1),
  artifactUrl: z.string().nullable(),
  artifactTitle: z.string().nullable(),
  text: z.string().min(1),
  fromKind: z.string().min(1),
  createdAt: z.string(),
}).strict()
export type OpenArtifactPendingWake = z.infer<typeof openArtifactPendingWakeSchema>

export const verifiedOpenArtifactReceiptSchema = z.object({
  ok: z.literal(true),
  kind: z.literal('open-artifact'),
  action: z.string().min(1),
  artifactId: z.string().min(1),
  url: z.string().min(1),
  viewUrl: z.string().nullable().default(null),
  artifactType: z.string().min(1),
  title: z.string().min(1),
})
export type VerifiedOpenArtifactReceipt = z.infer<typeof verifiedOpenArtifactReceiptSchema>

export function parseVerifiedOpenArtifactReceipt(rawOutput: string): VerifiedOpenArtifactReceipt | null {
  const marker = '<!--CLINMESH_OA_RECEIPT:'
  const markerIdx = rawOutput.indexOf(marker)
  if (markerIdx >= 0) {
    const endIdx = rawOutput.indexOf('-->', markerIdx + marker.length)
    if (endIdx > markerIdx) {
      try {
        const parsed = verifiedOpenArtifactReceiptSchema.safeParse(
          JSON.parse(rawOutput.slice(markerIdx + marker.length, endIdx)),
        )
        if (parsed.success) return parsed.data
      } catch {
        return null
      }
    }
  }
  try {
    const parsed = verifiedOpenArtifactReceiptSchema.safeParse(JSON.parse(rawOutput))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export type OpenArtifactWakeDeliverStatus = 'delivered' | 'resumed' | 'queued' | 'drafted' | 'failed'
export type OpenArtifactWakeAnswer =
  | OpenArtifactWakeDeliverStatus
  | { readonly status: OpenArtifactWakeDeliverStatus; readonly session?: string | undefined }

export interface OpenArtifactWakeDeliverParams {
  readonly session: string | null
  readonly workspace: string | null
  readonly text: string
  readonly artifact?: string | undefined
  readonly artifactId?: string | undefined
  readonly source?: {
    readonly kind?: string | undefined
    readonly artifactId?: string | undefined
    readonly url?: string | undefined
    readonly title?: string | undefined
    readonly root?: string | undefined
    readonly viewUrl?: string | null | undefined
    readonly threads?: readonly unknown[] | undefined
    readonly requests?: readonly unknown[] | undefined
    readonly summary?: string | undefined
    readonly reason?: string | undefined
    readonly from?: {
      readonly kind?: string | undefined
    } | undefined
  } | undefined
}
