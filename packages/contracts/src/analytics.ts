import {
  analyticalBatchQueryRequestSchema,
  analyticalBatchQueryResponseSchema,
  analyticalModelDescriptorSchema,
  analyticalModelIdSchema,
  analyticalQueryDefinitionSchema,
  analyticalQueryResultSchema,
} from './applications.ts'
import {
  dataClassificationSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
} from './data-foundation.ts'
import { dataNatureSchema } from './data-policy.ts'
import { z } from 'zod'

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

export {
  analyticalBatchQueryRequestSchema,
  analyticalBatchQueryResponseSchema,
  analyticalModelDescriptorSchema,
  analyticalModelIdSchema,
  analyticalQueryDefinitionSchema,
  analyticalQueryResultSchema,
}
