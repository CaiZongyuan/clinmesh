import { z } from 'zod'
import {
  assetVersionRefSchema,
  clinMeshAssetManifestSchema,
  safeRelativePosixPathSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
} from './data-foundation.ts'

export const COMPUTE_JOB_SCHEMA_VERSION = 'clinmesh.job.v1' as const
export const COMPUTE_JOB_OUTPUT_SCHEMA_VERSION = 'clinmesh.job-output.v1' as const
export const DEFAULT_COMPUTE_TRUST_PROFILE = 'local-trusted' as const

export const AUTHORIZED_COMPUTE_ROLE_CODES = [
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
] as const
export type AuthorizedComputeRoleCode = (typeof AUTHORIZED_COMPUTE_ROLE_CODES)[number]

export const computeJobKindSchema = z.enum([
  'ingestion',
  'transformation',
  'validation',
  'analysis',
  'document-parse',
  'evaluation',
])

export const computeProviderKindSchema = z.enum([
  'trusted-sql',
  'local-uv',
  'container-isolated',
])

export const computeTrustProfileSchema = z.enum([
  'local-trusted',
  'container-isolated',
])

export const computeJobStatusSchema = z.enum([
  'draft',
  'authorized',
  'queued',
  'starting',
  'running',
  'completed',
  'failed',
  'cancelled',
])

export const computeAttemptStatusSchema = z.enum([
  'starting',
  'running',
  'completed',
  'failed',
  'cancelled',
])

export const computePublishStatusSchema = z.enum([
  'unverified',
  'verified',
  'published',
  'rejected',
])

export const computePolicyOperationSchema = z.enum([
  'read',
  'analysis',
  'observed-research',
  'observed-model-training',
  'export',
])

export const computeJobProgramSchema = z.object({
  entrypoint: z.string().min(1).max(1_024),
  codeRef: z.string().min(1).max(1_024).optional(),
  inlineScript: z.string().min(1).max(200_000).optional(),
  args: z.array(z.string().max(4_096)).max(128).optional(),
  lockedEnvDir: z.string().min(1).max(2_000).optional(),
  containerImage: z.string().min(1).max(512).optional(),
  cpus: z.number().positive().max(64).optional(),
}).strict()

export const computeExpectedOutputSchema = z.object({
  path: safeRelativePosixPathSchema,
  mediaType: z.string().min(1).max(256).optional(),
  layer: z.enum(['bronze', 'silver', 'gold']).optional(),
  required: z.boolean().default(true),
}).strict()

export const computeEnvVarNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, 'Environment variable name must match ^[A-Z_][A-Z0-9_]*$')

export const computeJobSpecSchema = z.object({
  schemaVersion: z.literal(COMPUTE_JOB_SCHEMA_VERSION).default(COMPUTE_JOB_SCHEMA_VERSION),
  idempotencyKey: z.string().trim().min(1).max(256),
  kind: computeJobKindSchema,
  providerKind: computeProviderKindSchema,
  title: z.string().trim().min(1).max(512),
  inputs: z.array(assetVersionRefSchema).max(128).default([]),
  program: computeJobProgramSchema,
  parameters: z.record(z.string(), z.unknown()).default({}),
  envAllowlist: z.array(computeEnvVarNameSchema).max(64).default([]),
  timeoutMs: z.number().int().min(100).max(3_600_000).default(60_000),
  maxMemoryMb: z.number().int().min(32).max(262_144).optional(),
  expectedOutputs: z.array(computeExpectedOutputSchema).max(128).default([]),
  allowPublishOnVerify: z.boolean().default(false),
  policyOperation: computePolicyOperationSchema.optional(),
}).strict()

export const computeJobOutputFileSchema = z.object({
  path: safeRelativePosixPathSchema,
  sha256: sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  layer: z.enum(['bronze', 'silver', 'gold']).default('silver'),
  mediaType: z.string().min(1).max(256).optional(),
}).strict()

export const computeJobLineageEdgeSchema = z.object({
  parentAssetId: safeSingleSegmentIdSchema,
  parentVersion: safeSingleSegmentVersionSchema.optional(),
  childAssetId: safeSingleSegmentIdSchema,
  childVersion: safeSingleSegmentVersionSchema,
  snapshotId: z.string().min(1).max(256).optional(),
}).strict()

export const computeJobQualitySummarySchema = z.object({
  passed: z.boolean(),
  recordCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  notes: z.string().max(2_000).optional(),
}).strict()

export const computeJobOutputManifestSchema = z.object({
  schemaVersion: z.literal(COMPUTE_JOB_OUTPUT_SCHEMA_VERSION),
  jobId: z.string().min(1).max(256).optional(),
  assets: z.array(clinMeshAssetManifestSchema).min(1),
  files: z.array(computeJobOutputFileSchema).min(1),
  lineageEdges: z.array(computeJobLineageEdgeSchema).default([]),
  qualitySummary: computeJobQualitySummarySchema.optional(),
}).strict()

export const computeVerificationIssueSchema = z.object({
  code: z.string().min(1).max(128),
  severity: z.enum(['error', 'warning']),
  path: z.string().max(1_024).optional(),
  message: z.string().min(1).max(2_000),
}).strict()

export const computeVerificationReportSchema = z.object({
  verified: z.boolean(),
  manifestSchemaVersion: z.enum([
    COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
    'clinmesh.recipe-output.v1',
  ]).optional(),
  verifiedFileCount: z.number().int().nonnegative(),
  verifiedAssetCount: z.number().int().nonnegative(),
  qualitySummary: computeJobQualitySummarySchema.optional(),
  issues: z.array(computeVerificationIssueSchema),
  verifiedAt: z.iso.datetime({ offset: true }),
}).strict()

export const computeJobAttemptSchema = z.object({
  id: z.string().min(1).max(128),
  jobId: z.string().min(1).max(128),
  attemptNumber: z.number().int().min(1),
  providerKind: computeProviderKindSchema,
  status: computeAttemptStatusSchema,
  pid: z.number().int().positive().optional(),
  exitCode: z.number().int().optional(),
  workDir: z.string().min(1).max(2_000),
  stdoutPath: z.string().min(1).max(2_000).optional(),
  stderrPath: z.string().min(1).max(2_000).optional(),
  startedAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }).optional(),
  errorMessage: z.string().max(4_000).optional(),
}).strict()

export const computeJobRecordSchema = z.object({
  id: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(256),
  idempotencyKey: z.string().min(1).max(256),
  kind: computeJobKindSchema,
  providerKind: computeProviderKindSchema,
  title: z.string().min(1).max(512),
  spec: computeJobSpecSchema,
  status: computeJobStatusSchema,
  publishStatus: computePublishStatusSchema,
  verificationReport: computeVerificationReportSchema.optional(),
  publishedAssetRefs: z.array(assetVersionRefSchema).default([]),
  errorCode: z.string().min(1).max(128).optional(),
  errorMessage: z.string().max(4_000).optional(),
  createdBy: z.string().min(1).max(256),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).optional(),
  latestAttempt: computeJobAttemptSchema.optional(),
}).strict()

export const computeLogStreamSchema = z.enum(['combined', 'stdout', 'stderr'])

export const computeJobLogLineSchema = z.object({
  offset: z.number().int().nonnegative(),
  stream: z.enum(['stdout', 'stderr']),
  text: z.string(),
  timestamp: z.iso.datetime({ offset: true }).optional(),
}).strict()

export const computeJobLogBatchSchema = z.object({
  jobId: z.string().min(1).max(128),
  attemptNumber: z.number().int().min(1).optional(),
  stream: computeLogStreamSchema,
  cursor: z.number().int().nonnegative(),
  nextCursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  lines: z.array(computeJobLogLineSchema),
}).strict()

export const computeProviderCapabilitySchema = z.object({
  kind: computeProviderKindSchema,
  available: z.boolean(),
  reason: z.string().max(1_000).optional(),
  version: z.string().max(256).optional(),
  isolationLevel: z.enum(['in-process-sandbox', 'local-process', 'oci-container']),
  supportsCancel: z.boolean(),
  supportsStreamingLogs: z.boolean(),
  maxRecommendedMemoryMb: z.number().int().positive().optional(),
  allowedUnderProfiles: z.array(computeTrustProfileSchema),
}).strict()

export const computeTrustProfileConfigSchema = z.object({
  workspaceId: z.string().min(1).max(256),
  trustProfile: computeTrustProfileSchema.default(DEFAULT_COMPUTE_TRUST_PROFILE),
  uvBinary: z.string().min(1).max(1_024).optional(),
  containerRuntime: z.enum(['docker', 'podman']).optional(),
  updatedBy: z.string().min(1).max(256).optional(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

// ── HTTP API Request / Response Contracts ────────────────────────────────────

export const computeProvidersResponseSchema = z.object({
  trustProfile: computeTrustProfileSchema,
  config: computeTrustProfileConfigSchema,
  providers: z.array(computeProviderCapabilitySchema),
}).strict()

export const updateComputeConfigRequestSchema = z.object({
  trustProfile: computeTrustProfileSchema,
  uvBinary: z.string().trim().min(1).max(1_024).nullable().optional(),
  containerRuntime: z.enum(['docker', 'podman']).nullable().optional(),
}).strict()

export const submitComputeJobRequestSchema = computeJobSpecSchema

export const submitComputeJobResponseSchema = z.object({
  job: computeJobRecordSchema,
  deduplicated: z.boolean(),
}).strict()

export const listComputeJobsQuerySchema = z.object({
  status: computeJobStatusSchema.optional(),
  kind: computeJobKindSchema.optional(),
  providerKind: computeProviderKindSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict()

export const listComputeJobsResponseSchema = z.object({
  items: z.array(computeJobRecordSchema),
  total: z.number().int().nonnegative(),
}).strict()

export const getComputeJobResponseSchema = z.object({
  job: computeJobRecordSchema,
  attempts: z.array(computeJobAttemptSchema),
}).strict()

export const getComputeJobLogsQuerySchema = z.object({
  cursor: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(1_000).default(200),
  stream: computeLogStreamSchema.default('combined'),
}).strict()

export const cancelComputeJobResponseSchema = z.object({
  job: computeJobRecordSchema,
  cancelled: z.boolean(),
}).strict()

export const publishComputeJobRequestSchema = z.object({
  overwriteExisting: z.boolean().default(false),
}).strict()

export const publishComputeJobResponseSchema = z.object({
  job: computeJobRecordSchema,
  publishedAssets: z.array(assetVersionRefSchema),
  recordedLineageCount: z.number().int().nonnegative(),
}).strict()

// ── Exported TypeScript Types ────────────────────────────────────────────────

export type ComputeJobKind = z.infer<typeof computeJobKindSchema>
export type ComputeProviderKind = z.infer<typeof computeProviderKindSchema>
export type ComputeTrustProfile = z.infer<typeof computeTrustProfileSchema>
export type ComputeJobStatus = z.infer<typeof computeJobStatusSchema>
export type ComputeAttemptStatus = z.infer<typeof computeAttemptStatusSchema>
export type ComputePublishStatus = z.infer<typeof computePublishStatusSchema>
export type ComputePolicyOperation = z.infer<typeof computePolicyOperationSchema>
export type ComputeJobProgram = z.infer<typeof computeJobProgramSchema>
export type ComputeExpectedOutput = z.infer<typeof computeExpectedOutputSchema>
export type ComputeJobSpec = z.infer<typeof computeJobSpecSchema>
export type ComputeJobSpecInput = z.input<typeof computeJobSpecSchema>
export type ComputeJobOutputFile = z.infer<typeof computeJobOutputFileSchema>
export type ComputeJobLineageEdge = z.infer<typeof computeJobLineageEdgeSchema>
export type ComputeJobQualitySummary = z.infer<typeof computeJobQualitySummarySchema>
export type ComputeJobOutputManifest = z.infer<typeof computeJobOutputManifestSchema>
export type ComputeVerificationIssue = z.infer<typeof computeVerificationIssueSchema>
export type ComputeVerificationReport = z.infer<typeof computeVerificationReportSchema>
export type ComputeJobAttempt = z.infer<typeof computeJobAttemptSchema>
export type ComputeJobRecord = z.infer<typeof computeJobRecordSchema>
export type ComputeLogStream = z.infer<typeof computeLogStreamSchema>
export type ComputeJobLogLine = z.infer<typeof computeJobLogLineSchema>
export type ComputeJobLogBatch = z.infer<typeof computeJobLogBatchSchema>
export type ComputeProviderCapability = z.infer<typeof computeProviderCapabilitySchema>
export type ComputeTrustProfileConfig = z.infer<typeof computeTrustProfileConfigSchema>
export type ComputeProvidersResponse = z.infer<typeof computeProvidersResponseSchema>
export type UpdateComputeConfigRequest = z.infer<typeof updateComputeConfigRequestSchema>
export type SubmitComputeJobRequest = z.input<typeof submitComputeJobRequestSchema>
export type SubmitComputeJobResponse = z.infer<typeof submitComputeJobResponseSchema>
export type ListComputeJobsQuery = z.infer<typeof listComputeJobsQuerySchema>
export type ListComputeJobsResponse = z.infer<typeof listComputeJobsResponseSchema>
export type GetComputeJobResponse = z.infer<typeof getComputeJobResponseSchema>
export type GetComputeJobLogsQuery = z.infer<typeof getComputeJobLogsQuerySchema>
export type CancelComputeJobResponse = z.infer<typeof cancelComputeJobResponseSchema>
export type PublishComputeJobRequest = z.input<typeof publishComputeJobRequestSchema>
export type PublishComputeJobResponse = z.infer<typeof publishComputeJobResponseSchema>
