import { z } from 'zod'
import {
  assetCategorySchema,
  assetLicenseSchema,
  assetOriginSchema,
  clinMeshAssetManifestSchema,
  dataClassificationSchema,
  deidentificationAttestationSchema,
  httpOrHttpsRemoteUrlSchema,
  httpsOnlyRemoteUrlSchema,
  huggingFaceRepoIdSchema,
  packKindSchema,
  safeRelativePosixPathSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
} from './data-foundation.ts'
import {
  dataNatureSchema,
  dataUsagePolicySchema,
  policyEvaluationResultSchema,
} from './data-policy.ts'

export const DATASET_PROFILE_SCHEMA_VERSION = 'clinmesh.dataset-profile.v1' as const

export const dataSourceKindSchema = z.enum([
  'local',
  'http',
  's3',
  'huggingface',
  'physionet-local',
])

export const profileableDatasetFormatSchema = z.enum([
  'parquet',
  'csv',
  'csv.gz',
  'gzip',
  'tsv',
  'json',
  'ndjson',
  'jsonl',
])

const DNS_BUCKET_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]{1,61}[a-z0-9])?$/

function validateS3VirtualHostBucket(
  cfg: { readonly bucket: string; readonly forcePathStyle: boolean },
  ctx: z.RefinementCtx,
): void {
  if (cfg.forcePathStyle === false && (!DNS_BUCKET_NAME_RE.test(cfg.bucket) || cfg.bucket.includes('..'))) {
    ctx.addIssue({
      code: 'custom',
      path: ['bucket'],
      message: `S3 bucket "${cfg.bucket}" must be a valid DNS-safe bucket name when forcePathStyle is false`,
    })
  }
}

const localPathStringSchema = z
  .string()
  .trim()
  .min(1)
  .max(2_000)
  .refine(value => !value.includes('\0'), {
    message: 'Local path must not contain NUL bytes',
  })

const safeHuggingFaceRevisionSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    value =>
      /^[A-Za-z0-9._-]+$/.test(value)
      && value !== '.'
      && value !== '..'
      && !value.includes('..'),
    {
      message: 'Hugging Face revision must be a single safe branch, tag, or commit reference',
    },
  )

const dataSourceCommonInputFields = {
  sourceId: safeSingleSegmentIdSchema,
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(2_000).optional(),
}

const dataSourceCommonPublicFields = {
  ...dataSourceCommonInputFields,
  hasCredentials: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
}

export const localDataSourceInputSchema = z.object({
  ...dataSourceCommonInputFields,
  kind: z.literal('local'),
  rootDir: localPathStringSchema,
  defaultRelativePath: safeRelativePosixPathSchema.optional(),
}).strict()

export const httpDataSourceInputSchema = z.object({
  ...dataSourceCommonInputFields,
  kind: z.literal('http'),
  baseUrl: httpOrHttpsRemoteUrlSchema,
  defaultRelativePath: safeRelativePosixPathSchema.optional(),
  expectedSha256: sha256HexSchema.optional(),
  maxBytes: z.number().int().positive().max(512 * 1024 * 1024).optional(),
}).strict()

export const s3DataSourceInputSchema = z.object({
  ...dataSourceCommonInputFields,
  kind: z.literal('s3'),
  endpoint: httpsOnlyRemoteUrlSchema.optional(),
  bucket: safeSingleSegmentIdSchema,
  region: z.string().trim().min(1).max(128).default('us-east-1'),
  prefix: safeRelativePosixPathSchema.optional(),
  forcePathStyle: z.boolean().default(true),
  localMirrorRootDir: localPathStringSchema.optional(),
}).strict().superRefine(validateS3VirtualHostBucket)

export const huggingFaceDataSourceInputSchema = z.object({
  ...dataSourceCommonInputFields,
  kind: z.literal('huggingface'),
  repoId: huggingFaceRepoIdSchema,
  revision: safeHuggingFaceRevisionSchema.default('main'),
  defaultFilePath: safeRelativePosixPathSchema.optional(),
  hubBaseUrl: httpsOnlyRemoteUrlSchema.default('https://huggingface.co'),
}).strict()

export const physioNetLocalDataSourceInputSchema = z.object({
  ...dataSourceCommonInputFields,
  kind: z.literal('physionet-local'),
  rootDir: localPathStringSchema,
  datasetSlug: safeSingleSegmentIdSchema,
  datasetVersion: safeSingleSegmentVersionSchema.default('2.2'),
  accessTier: z.enum(['open', 'credentialed']).default('credentialed'),
  defaultClassification: z.enum(['public-deidentified', 'controlled-deidentified']).default('controlled-deidentified'),
  defaultOrigin: z.enum(['open-dataset', 'deidentified-real']).default('deidentified-real'),
  defaultDeidentification: deidentificationAttestationSchema.optional(),
}).strict()

export const dataSourceConfigInputSchema = z.discriminatedUnion('kind', [
  localDataSourceInputSchema,
  httpDataSourceInputSchema,
  s3DataSourceInputSchema,
  huggingFaceDataSourceInputSchema,
  physioNetLocalDataSourceInputSchema,
]).superRefine((cfg, ctx) => {
  if (cfg.kind === 's3' && cfg.endpoint === undefined && cfg.localMirrorRootDir === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['endpoint'],
      message: 'S3 data source requires either an HTTPS endpoint or a localMirrorRootDir',
    })
  }
})

export const localDataSourceConfigSchema = z.object({
  ...dataSourceCommonPublicFields,
  kind: z.literal('local'),
  rootDir: localPathStringSchema,
  defaultRelativePath: safeRelativePosixPathSchema.optional(),
}).strict()

export const httpDataSourceConfigSchema = z.object({
  ...dataSourceCommonPublicFields,
  kind: z.literal('http'),
  baseUrl: httpOrHttpsRemoteUrlSchema,
  defaultRelativePath: safeRelativePosixPathSchema.optional(),
  expectedSha256: sha256HexSchema.optional(),
  maxBytes: z.number().int().positive().max(512 * 1024 * 1024).optional(),
}).strict()

export const s3DataSourceConfigSchema = z.object({
  ...dataSourceCommonPublicFields,
  kind: z.literal('s3'),
  endpoint: httpsOnlyRemoteUrlSchema.optional(),
  bucket: safeSingleSegmentIdSchema,
  region: z.string().trim().min(1).max(128).default('us-east-1'),
  prefix: safeRelativePosixPathSchema.optional(),
  forcePathStyle: z.boolean().default(true),
  localMirrorRootDir: localPathStringSchema.optional(),
}).strict().superRefine(validateS3VirtualHostBucket)

export const huggingFaceDataSourceConfigSchema = z.object({
  ...dataSourceCommonPublicFields,
  kind: z.literal('huggingface'),
  repoId: huggingFaceRepoIdSchema,
  revision: safeHuggingFaceRevisionSchema.default('main'),
  defaultFilePath: safeRelativePosixPathSchema.optional(),
  hubBaseUrl: httpsOnlyRemoteUrlSchema.default('https://huggingface.co'),
}).strict()

export const physioNetLocalDataSourceConfigSchema = z.object({
  ...dataSourceCommonPublicFields,
  kind: z.literal('physionet-local'),
  rootDir: localPathStringSchema,
  datasetSlug: safeSingleSegmentIdSchema,
  datasetVersion: safeSingleSegmentVersionSchema.default('2.2'),
  accessTier: z.enum(['open', 'credentialed']).default('credentialed'),
  defaultClassification: z.enum(['public-deidentified', 'controlled-deidentified']).default('controlled-deidentified'),
  defaultOrigin: z.enum(['open-dataset', 'deidentified-real']).default('deidentified-real'),
  defaultDeidentification: deidentificationAttestationSchema.optional(),
}).strict()

/**
 * Non-secret public representation of a registered Data Source.
 * Exposes ONLY `hasCredentials: boolean` — NEVER raw tokens, access keys, or secrets.
 */
export const dataSourceConfigSchema = z.discriminatedUnion('kind', [
  localDataSourceConfigSchema,
  httpDataSourceConfigSchema,
  s3DataSourceConfigSchema,
  huggingFaceDataSourceConfigSchema,
  physioNetLocalDataSourceConfigSchema,
]).superRefine((cfg, ctx) => {
  if (cfg.kind === 's3' && cfg.endpoint === undefined && cfg.localMirrorRootDir === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['endpoint'],
      message: 'S3 data source requires either an HTTPS endpoint or a localMirrorRootDir',
    })
  }
})

export const dataSourceCredentialsInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('s3'),
    accessKeyId: z.string().min(1).max(512),
    secretAccessKey: z.string().min(1).max(2_048),
    sessionToken: z.string().min(1).max(4_096).optional(),
  }).strict(),
  z.object({
    kind: z.literal('huggingface'),
    token: z.string().min(1).max(2_048),
  }).strict(),
])

export const upsertDataSourceRequestSchema = z.object({
  source: dataSourceConfigInputSchema,
  credentials: dataSourceCredentialsInputSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.credentials !== undefined && value.source.kind !== value.credentials.kind) {
    ctx.addIssue({
      code: 'custom',
      path: ['credentials', 'kind'],
      message: `Credential kind "${value.credentials.kind}" does not match data source kind "${value.source.kind}"`,
    })
  }
})

export const syncDeidentificationInputSchema = z.object({
  attestedBy: z.string().trim().min(1).max(256),
  attestedAt: z.iso.datetime({ offset: true }),
  method: z.string().trim().min(1).max(256),
  noDirectIdentifiers: z.boolean(),
  notes: z.string().trim().max(2_000).optional(),
}).strict()

export const dataSourceSyncRequestSchema = z.object({
  assetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema.default('1.0.0'),
  title: z.string().trim().min(1).max(512),
  description: z.string().trim().max(4_000).optional(),
  category: assetCategorySchema.default('research'),
  packKind: packKindSchema.default('dataset-package'),
  format: z.enum(['parquet', 'csv', 'csv.gz', 'tsv', 'json', 'ndjson', 'jsonl', 'gzip', 'binary']).optional(),
  relativePath: safeRelativePosixPathSchema.optional(),
  url: httpOrHttpsRemoteUrlSchema.optional(),
  expectedSha256: sha256HexSchema.optional(),
  classification: dataClassificationSchema.optional(),
  origin: assetOriginSchema.optional(),
  nature: dataNatureSchema.optional(),
  usagePolicy: dataUsagePolicySchema.optional(),
  license: assetLicenseSchema.optional(),
  deidentification: syncDeidentificationInputSchema.optional(),
  containsRawPhi: z.boolean().optional(),
  containsCaseTruth: z.boolean().optional(),
  publisher: z.string().trim().min(1).max(256).optional(),
  maxBytes: z.number().int().positive().max(512 * 1024 * 1024).optional(),
}).strict()

export const dataSourceSyncResultSchema = z.object({
  sourceId: safeSingleSegmentIdSchema,
  sourceKind: dataSourceKindSchema,
  assetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  blobKey: z.string().min(1).max(1_024),
  storageUri: z.string().min(1).max(2_000),
  format: z.string().min(1).max(128),
  sha256: sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  classification: dataClassificationSchema,
  nature: dataNatureSchema,
  policyDecision: policyEvaluationResultSchema,
  manifest: clinMeshAssetManifestSchema,
  syncedAt: z.iso.datetime({ offset: true }),
}).strict()

export const dataSourceListResponseSchema = z.object({
  items: z.array(dataSourceConfigSchema),
  total: z.number().int().nonnegative(),
}).strict()

export const deleteDataSourceResponseSchema = z.object({
  deleted: z.boolean(),
  sourceId: safeSingleSegmentIdSchema,
}).strict()

// ── DuckDB Dataset Profiler Contracts ────────────────────────────────────────

export const columnHistogramBinSchema = z.object({
  binIndex: z.number().int().nonnegative(),
  lowerBound: z.number().finite(),
  upperBound: z.number().finite(),
  count: z.number().int().nonnegative(),
}).strict()

export const columnTopValueSchema = z.object({
  value: z.string().max(256),
  count: z.number().int().positive(),
  ratio: z.number().min(0).max(1),
}).strict()

export const topValuesRedactedReasonSchema = z.enum([
  'identifier-column',
  'high-cardinality',
  'free-text',
  'k-anonymity',
  'numeric-column',
])

export const columnProfileMetricsSchema = z.object({
  name: z.string().min(1).max(256),
  duckdbType: z.string().min(1).max(128),
  rowCount: z.number().int().nonnegative(),
  nullCount: z.number().int().nonnegative(),
  missingRate: z.number().min(0).max(1),
  distinctCount: z.number().int().nonnegative(),
  uniqueRate: z.number().min(0).max(1),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  mean: z.number().finite().optional(),
  stddev: z.number().finite().optional(),
  p25: z.number().finite().optional(),
  p50: z.number().finite().optional(),
  p75: z.number().finite().optional(),
  histogramBins: z.array(columnHistogramBinSchema).max(16).optional(),
  iqrOutlierCount: z.number().int().nonnegative().optional(),
  topValues: z.array(columnTopValueSchema).max(5).optional(),
  topValuesRedactedReason: topValuesRedactedReasonSchema.optional(),
}).strict()

export const datasetProfileReportSchema = z.object({
  schemaVersion: z.literal(DATASET_PROFILE_SCHEMA_VERSION),
  assetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  sha256: sha256HexSchema,
  format: profileableDatasetFormatSchema,
  rowCount: z.number().int().nonnegative(),
  columnCount: z.number().int().nonnegative(),
  columns: z.array(columnProfileMetricsSchema),
  profiledAt: z.iso.datetime({ offset: true }),
  durationMs: z.number().int().nonnegative(),
  cached: z.boolean().optional(),
}).strict()

export const profileAssetRequestSchema = z.object({
  version: safeSingleSegmentVersionSchema.optional(),
  forceRefresh: z.boolean().default(false),
  format: profileableDatasetFormatSchema.optional(),
}).strict()

export type DataSourceKind = z.infer<typeof dataSourceKindSchema>
export type ProfileableDatasetFormat = z.infer<typeof profileableDatasetFormatSchema>
export type LocalDataSourceInput = z.infer<typeof localDataSourceInputSchema>
export type HttpDataSourceInput = z.infer<typeof httpDataSourceInputSchema>
export type S3DataSourceInput = z.infer<typeof s3DataSourceInputSchema>
export type HuggingFaceDataSourceInput = z.infer<typeof huggingFaceDataSourceInputSchema>
export type PhysioNetLocalDataSourceInput = z.infer<typeof physioNetLocalDataSourceInputSchema>
export type DataSourceConfigInput = z.input<typeof dataSourceConfigInputSchema>
export type ParsedDataSourceConfigInput = z.infer<typeof dataSourceConfigInputSchema>
export type LocalDataSourceConfig = z.infer<typeof localDataSourceConfigSchema>
export type HttpDataSourceConfig = z.infer<typeof httpDataSourceConfigSchema>
export type S3DataSourceConfig = z.infer<typeof s3DataSourceConfigSchema>
export type HuggingFaceDataSourceConfig = z.infer<typeof huggingFaceDataSourceConfigSchema>
export type PhysioNetLocalDataSourceConfig = z.infer<typeof physioNetLocalDataSourceConfigSchema>
export type DataSourceConfig = z.infer<typeof dataSourceConfigSchema>
export type DataSourceCredentialsInput = z.infer<typeof dataSourceCredentialsInputSchema>
export type UpsertDataSourceRequest = z.input<typeof upsertDataSourceRequestSchema>
export type ParsedUpsertDataSourceRequest = z.infer<typeof upsertDataSourceRequestSchema>
export type SyncDeidentificationInput = z.infer<typeof syncDeidentificationInputSchema>
export type DataSourceSyncRequest = z.input<typeof dataSourceSyncRequestSchema>
export type ParsedDataSourceSyncRequest = z.infer<typeof dataSourceSyncRequestSchema>
export type DataSourceSyncResult = z.infer<typeof dataSourceSyncResultSchema>
export type DataSourceListResponse = z.infer<typeof dataSourceListResponseSchema>
export type DeleteDataSourceResponse = z.infer<typeof deleteDataSourceResponseSchema>
export type ColumnHistogramBin = z.infer<typeof columnHistogramBinSchema>
export type ColumnTopValue = z.infer<typeof columnTopValueSchema>
export type TopValuesRedactedReason = z.infer<typeof topValuesRedactedReasonSchema>
export type ColumnProfileMetrics = z.infer<typeof columnProfileMetricsSchema>
export type DatasetProfileReport = z.infer<typeof datasetProfileReportSchema>
export type ProfileAssetRequest = z.input<typeof profileAssetRequestSchema>
export type ParsedProfileAssetRequest = z.infer<typeof profileAssetRequestSchema>
