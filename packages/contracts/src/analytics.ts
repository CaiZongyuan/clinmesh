import {
  dataClassificationSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
} from './data-foundation.ts'
import { dataNatureSchema } from './data-policy.ts'
import { z } from 'zod'

export const ANALYTICS_MAX_QUERY_LIMIT = 500
export const ANALYTICS_MAX_BATCH_QUERIES = 12

export const ANALYTICS_ENGINE_KINDS = [
  'chartjs',
  'vegalite',
  'perspective',
  'mosaic',
] as const

export const analyticsEngineKindSchema = z.enum(ANALYTICS_ENGINE_KINDS)
export type AnalyticsEngineKind = z.infer<typeof analyticsEngineKindSchema>

export const analyticsDatasetSourceKindSchema = z.enum([
  'semantic-model',
  'catalog-asset',
  'synthetic-benchmark',
])
export type AnalyticsDatasetSourceKind = z.infer<typeof analyticsDatasetSourceKindSchema>

/** Built-in 7 semantic model IDs (100% backward compatible). */
export const analyticalModelIdSchema = z.enum([
  'his_encounters',
  'his_observations',
  'his_diagnoses',
  'his_medications',
  'specialty_diabetes_cohort',
  'specialty_cardiovascular_cohort',
  'specialty_ckd_cohort',
])
export type AnalyticalModelId = z.infer<typeof analyticalModelIdSchema>

/**
 * Universal dataset identifier accepting any of the 7 built-in models,
 * observed cohort shorthands (e.g. `open_pima_diabetes`), or catalog `assetId` / `assetId@version`.
 */
export const datasetKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._@-]{0,255}$/, '非法 datasetKey 格式')
  .refine(
    v => !v.includes('..') && !v.includes('/') && !v.includes('\\'),
    'datasetKey 禁止包含路径穿越字符',
  )
export type DatasetKey = z.infer<typeof datasetKeySchema>

/**
 * Column name regex supporting both snake_case HIS/specialty columns and
 * uppercase/mixed-case real observational dataset columns (e.g. NHANES `LBXGH`, `WTMEC2YR`, `SEQN`).
 * Runtime compilation always enforces schema whitelist + double-quote identifier escaping.
 */
export const analyticalColumnNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/)

export const analyticalMeasureIdSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)

export const analyticalMeasureAggSchema = z.enum([
  'count',
  'count_distinct',
  'sum',
  'avg',
  'min',
  'max',
  'ratio',
])

export const analyticalFilterOpSchema = z.enum([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'contains',
  'is_null',
  'not_null',
])

export const analyticalFilterValueSchema = z.union([
  z.string().max(200),
  z.number().finite(),
  z.boolean(),
  z.array(z.union([z.string().max(120), z.number().finite()])).max(50),
])

export const analyticalFilterSchema = z.object({
  field: analyticalColumnNameSchema,
  op: analyticalFilterOpSchema,
  value: analyticalFilterValueSchema.optional(),
}).strict()
export type AnalyticalFilter = z.infer<typeof analyticalFilterSchema>

export const analyticalMeasureSchema = z.object({
  id: analyticalMeasureIdSchema,
  label: z.string().min(1).max(120),
  agg: analyticalMeasureAggSchema,
  field: analyticalColumnNameSchema.optional(),
  /** For `ratio` measures: deterministic SUM(numerator) / NULLIF(SUM(denominator), 0). */
  numeratorField: analyticalColumnNameSchema.optional(),
  denominatorField: analyticalColumnNameSchema.optional(),
  /** Optional condition for conditional rate/ratio numerator (e.g. `hba1c_pct < 7.0`). */
  numeratorEquals: z.union([z.string().max(120), z.number().finite(), z.boolean()]).optional(),
  numeratorThresholdOp: z.enum(['lt', 'lte', 'gt', 'gte']).optional(),
  numeratorThresholdValue: z.number().finite().optional(),
  unit: z.string().max(32).optional(),
  precision: z.number().int().min(0).max(4).optional(),
}).strict()
export type AnalyticalMeasure = z.infer<typeof analyticalMeasureSchema>

export const analyticalOrderBySchema = z.object({
  field: analyticalColumnNameSchema,
  direction: z.enum(['asc', 'desc']).default('desc'),
}).strict()
export type AnalyticalOrderBy = z.infer<typeof analyticalOrderBySchema>

export const analyticalQueryDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  title: z.string().min(1).max(160),
  description: z.string().max(500).optional(),
  /** Legacy built-in semantic model ID (at least one of `model` or `datasetKey` is required). */
  model: analyticalModelIdSchema.optional(),
  /** Generalized Data Studio dataset key (built-in model, `open_*` shorthand, or `assetId@version`). */
  datasetKey: datasetKeySchema.optional(),
  dimensions: z.array(analyticalColumnNameSchema).max(6).default([]),
  measures: z.array(analyticalMeasureSchema).max(12).default([]),
  selectFields: z.array(analyticalColumnNameSchema).max(20).optional(),
  filters: z.array(analyticalFilterSchema).max(16).default([]),
  orderBy: z.array(analyticalOrderBySchema).max(4).default([]),
  limit: z.number().int().min(1).max(ANALYTICS_MAX_QUERY_LIMIT).default(100),
}).strict().superRefine((val, ctx) => {
  if (val.model === undefined && val.datasetKey === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['datasetKey'],
      message: '必须指定 model 或 datasetKey 之一。',
    })
  }
  if (val.model !== undefined && val.datasetKey !== undefined && val.model !== val.datasetKey) {
    ctx.addIssue({
      code: 'custom',
      path: ['datasetKey'],
      message: '同时提供 model 与 datasetKey 时两者必须一致。',
    })
  }
})
export type AnalyticalQueryDefinition = z.infer<typeof analyticalQueryDefinitionSchema>

export function resolveAnalyticalQueryDatasetKey(
  query: Pick<AnalyticalQueryDefinition, 'model' | 'datasetKey'>,
): string {
  return query.datasetKey ?? query.model ?? ''
}

export const analyticalColumnMetaSchema = z.object({
  name: z.string(),
  type: z.enum(['string', 'number', 'boolean', 'date']),
  label: z.string(),
  unit: z.string().optional(),
  description: z.string().optional(),
  isDimension: z.boolean(),
  isMetric: z.boolean(),
}).strict()
export type AnalyticalColumnMeta = z.infer<typeof analyticalColumnMetaSchema>

export const analyticalModelDescriptorSchema = z.object({
  id: analyticalModelIdSchema,
  title: z.string(),
  description: z.string(),
  sourceKind: z.enum(['his-live-view', 'duckdb-lakehouse-cohort']),
  grain: z.string(),
  classification: z.enum(['synthetic', 'public-deidentified']),
  license: z.string(),
  attribution: z.string(),
  available: z.boolean(),
  rowCount: z.number().int().nonnegative(),
  snapshotId: z.string(),
  columns: z.array(analyticalColumnMetaSchema),
}).strict()
export type AnalyticalModelDescriptor = z.infer<typeof analyticalModelDescriptorSchema>

export const analyticalQueryLineageSchema = z.object({
  /** Built-in model ID or canonical datasetKey for Data Catalog assets. */
  model: z.string().min(1).max(256),
  datasetKey: z.string().min(1).max(256).optional(),
  sourceKind: z.enum([
    'his-live-view',
    'duckdb-lakehouse-cohort',
    'catalog-asset',
    'synthetic-benchmark',
  ]),
  tableName: z.string(),
  workspaceId: z.string(),
  epoch: z.string(),
  snapshotId: z.string(),
  nature: dataNatureSchema.optional(),
  classification: dataClassificationSchema,
  license: z.string(),
  attribution: z.string(),
  policyDecision: z.enum(['allow', 'advisory']).optional(),
  advisoryWarnings: z.array(z.string()).optional(),
  executedAt: z.iso.datetime({ offset: true }),
}).strict()
export type AnalyticalQueryLineage = z.infer<typeof analyticalQueryLineageSchema>

export const analyticalQueryProfileSchema = z.object({
  durationMs: z.number().nonnegative(),
  cacheHit: z.boolean(),
  cacheKey: z.string(),
  consolidatedGroupSize: z.number().int().positive(),
  sampleSizeN: z.number().int().nonnegative(),
  returnedRowCount: z.number().int().nonnegative(),
  missingCounts: z.record(z.string(), z.number().int().nonnegative()),
  compiledSqlPreview: z.string(),
  explainPlan: z.string().optional(),
}).strict()
export type AnalyticalQueryProfile = z.infer<typeof analyticalQueryProfileSchema>

export const analyticalQueryResultSchema = z.object({
  queryId: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  lineage: analyticalQueryLineageSchema,
  profile: analyticalQueryProfileSchema,
}).strict()
export type AnalyticalQueryResult = z.infer<typeof analyticalQueryResultSchema>

export const analyticalBatchQueryRequestSchema = z.object({
  queries: z.array(analyticalQueryDefinitionSchema).min(1).max(ANALYTICS_MAX_BATCH_QUERIES),
  includeProfile: z.boolean().default(false),
  appId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/).optional(),
}).strict()
export type AnalyticalBatchQueryRequest = z.infer<typeof analyticalBatchQueryRequestSchema>

export const analyticalBatchQueryResponseSchema = z.object({
  results: z.record(z.string(), analyticalQueryResultSchema),
  totalDurationMs: z.number().nonnegative(),
  physicalScans: z.number().int().nonnegative(),
  requestedQueries: z.number().int().positive(),
  cacheHits: z.number().int().nonnegative(),
}).strict()
export type AnalyticalBatchQueryResponse = z.infer<typeof analyticalBatchQueryResponseSchema>

export const analyticsColumnSchema = z.object({
  name: z.string().trim().min(1).max(128),
  type: z.enum(['string', 'number', 'boolean', 'date']),
  label: z.string().trim().min(1).max(128).optional(),
}).strict()
export type AnalyticsColumn = z.infer<typeof analyticsColumnSchema>

export const analyticsDatasetDescriptorSchema = z.object({
  datasetKey: z.string().trim().min(1).max(256),
  sourceKind: analyticsDatasetSourceKindSchema,
  title: z.string().trim().min(1).max(256),
  description: z.string().max(1_000).default(''),
  modelId: analyticalModelIdSchema.optional(),
  assetId: safeSingleSegmentIdSchema.optional(),
  version: safeSingleSegmentVersionSchema.optional(),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  rowCountEstimate: z.number().int().nonnegative().optional(),
  format: z.string().trim().min(1).max(64).optional(),
  columns: z.array(analyticsColumnSchema).max(256).default([]),
}).strict()
export type AnalyticsDatasetDescriptor = z.infer<typeof analyticsDatasetDescriptorSchema>

export const listAnalyticsDatasetsResponseSchema = z.object({
  datasets: z.array(analyticsDatasetDescriptorSchema),
  models: z.array(analyticalModelDescriptorSchema),
}).strict()
export type ListAnalyticsDatasetsResponse = z.infer<typeof listAnalyticsDatasetsResponseSchema>

// ── Perspective Virtual Server Contract ─────────────────────────────────────

export const perspectiveAggregateOpSchema = z.enum([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'distinct count',
])
export type PerspectiveAggregateOp = z.infer<typeof perspectiveAggregateOpSchema>

export const perspectiveFilterOpSchema = z.enum([
  '==',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'contains',
  'is null',
  'is not null',
])
export type PerspectiveFilterOp = z.infer<typeof perspectiveFilterOpSchema>

export const perspectiveFilterSchema = z.object({
  column: z.string().trim().min(1).max(128),
  op: perspectiveFilterOpSchema,
  value: z.union([z.string().max(256), z.number(), z.boolean(), z.null()]).optional(),
}).strict()
export type PerspectiveFilter = z.infer<typeof perspectiveFilterSchema>

export const perspectiveSortSchema = z.object({
  column: z.string().trim().min(1).max(128),
  direction: z.enum(['asc', 'desc']).default('asc'),
}).strict()
export type PerspectiveSort = z.infer<typeof perspectiveSortSchema>

export const perspectiveViewConfigSchema = z.object({
  groupBy: z.array(z.string().trim().min(1).max(128)).max(8).default([]),
  splitBy: z.array(z.string().trim().min(1).max(128)).max(4).default([]),
  columns: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
  aggregates: z.record(z.string().trim().min(1).max(128), perspectiveAggregateOpSchema).default({}),
  filters: z.array(perspectiveFilterSchema).max(32).default([]),
  sort: z.array(perspectiveSortSchema).max(8).default([]),
  limit: z.number().int().min(1).max(10_000).default(500),
  offset: z.number().int().min(0).max(1_000_000).default(0),
}).strict()
export type PerspectiveViewConfig = z.infer<typeof perspectiveViewConfigSchema>

export const analyticsDatasetTargetSchema = z.object({
  modelId: analyticalModelIdSchema.optional(),
  assetId: safeSingleSegmentIdSchema.optional(),
  version: safeSingleSegmentVersionSchema.optional(),
}).strict().superRefine((val, ctx) => {
  const hasModel = val.modelId !== undefined
  const hasAsset = val.assetId !== undefined
  if (hasModel === hasAsset) {
    ctx.addIssue({
      code: 'custom',
      message: 'Specify exactly one of modelId or assetId',
    })
  }
})
export type AnalyticsDatasetTarget = z.infer<typeof analyticsDatasetTargetSchema>

export const perspectiveVirtualRequestSchema = z.object({
  target: analyticsDatasetTargetSchema,
  viewConfig: perspectiveViewConfigSchema.default(() => ({
    groupBy: [],
    splitBy: [],
    columns: [],
    aggregates: {},
    filters: [],
    sort: [],
    limit: 500,
    offset: 0,
  })),
  format: z.enum(['columnar-json', 'arrow-ipc']).default('columnar-json'),
}).strict()
export type PerspectiveVirtualRequest = z.infer<typeof perspectiveVirtualRequestSchema>

export const perspectiveVirtualResponseSchema = z.object({
  datasetKey: z.string(),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  schema: z.array(analyticsColumnSchema),
  columns: z.record(z.string(), z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  rowCount: z.number().int().nonnegative(),
  totalRowsEstimate: z.number().int().nonnegative(),
  truncated: z.boolean(),
  transport: z.enum(['columnar-json', 'arrow-ipc-base64']),
  arrowIpcBase64: z.string().optional(),
  durationMs: z.number().nonnegative(),
  cacheHit: z.boolean(),
}).strict()
export type PerspectiveVirtualResponse = z.infer<typeof perspectiveVirtualResponseSchema>

// ── Mosaic Isolated Single-Snapshot Read-Only Sandbox Contract ──────────────

export const mosaicQueryRequestSchema = z.object({
  target: analyticsDatasetTargetSchema,
  sql: z.string().trim().min(1).max(8_192),
  format: z.enum(['json', 'arrow-ipc']).default('json'),
  maxRows: z.number().int().min(1).max(10_000).default(2_000),
}).strict()
export type MosaicQueryRequest = z.infer<typeof mosaicQueryRequestSchema>

export const mosaicQueryResponseSchema = z.object({
  datasetKey: z.string(),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  schema: z.array(analyticsColumnSchema),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  rowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  transport: z.enum(['json', 'arrow-ipc-base64']),
  arrowIpcBase64: z.string().optional(),
  durationMs: z.number().nonnegative(),
  sandboxEnforced: z.literal(true),
}).strict()
export type MosaicQueryResponse = z.infer<typeof mosaicQueryResponseSchema>

// ── Synthetic Performance Benchmark Materialization Contract ────────────────

export const materializeSyntheticBenchmarkRequestSchema = z.object({
  rowCount: z.number().int().min(1_000).max(1_000_000).default(100_000),
  assetId: safeSingleSegmentIdSchema.default('synthetic-benchmark-explorer'),
  version: safeSingleSegmentVersionSchema.default('1.0.0'),
  seed: z.number().int().min(1).max(2_147_483_647).default(42),
}).strict()
export type MaterializeSyntheticBenchmarkRequest = z.infer<typeof materializeSyntheticBenchmarkRequestSchema>

export const materializeSyntheticBenchmarkResponseSchema = z.object({
  assetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  rowCount: z.number().int().positive(),
  byteLength: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  nature: z.literal('simulated'),
  classification: z.literal('synthetic'),
  durationMs: z.number().nonnegative(),
  cached: z.boolean(),
}).strict()
export type MaterializeSyntheticBenchmarkResponse = z.infer<typeof materializeSyntheticBenchmarkResponseSchema>

// ── Explorer Comparison Telemetry & View Generation ─────────────────────────

export const explorerTelemetryRecordSchema = z.object({
  engine: analyticsEngineKindSchema,
  datasetKey: z.string().trim().min(1),
  coldStartMs: z.number().nonnegative(),
  queryLatencyMs: z.number().nonnegative(),
  rowCount: z.number().int().nonnegative(),
  heapUsedMb: z.number().nonnegative().nullable(),
  recordedAt: z.string(),
}).strict()
export type ExplorerTelemetryRecord = z.infer<typeof explorerTelemetryRecordSchema>

export const explorerGeneratedViewSpecSchema = z.object({
  engine: analyticsEngineKindSchema,
  datasetKey: z.string().trim().min(1),
  title: z.string().trim().min(1).max(160),
  rationale: z.string().max(500),
  chartType: z.enum(['bar', 'line', 'scatter', 'table', 'pivot']).default('bar'),
  xField: z.string().trim().min(1).max(128).optional(),
  yField: z.string().trim().min(1).max(128).optional(),
  colorField: z.string().trim().min(1).max(128).optional(),
  aggregate: perspectiveAggregateOpSchema.default('count'),
  perspectiveViewConfig: perspectiveViewConfigSchema.optional(),
  mosaicSql: z.string().max(4_096).optional(),
  vegaLiteSpec: z.record(z.string(), z.unknown()).optional(),
}).strict()
export type ExplorerGeneratedViewSpec = z.infer<typeof explorerGeneratedViewSpecSchema>
