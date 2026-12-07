import { z } from 'zod'
import {
  ANALYTICS_MAX_BATCH_QUERIES,
  ANALYTICS_MAX_QUERY_LIMIT,
  analyticalBatchQueryRequestSchema,
  analyticalBatchQueryResponseSchema,
  analyticalColumnMetaSchema,
  analyticalColumnNameSchema,
  analyticalFilterOpSchema,
  analyticalFilterSchema,
  analyticalFilterValueSchema,
  analyticalMeasureAggSchema,
  analyticalMeasureIdSchema,
  analyticalMeasureSchema,
  analyticalModelDescriptorSchema,
  analyticalModelIdSchema,
  analyticalOrderBySchema,
  analyticalQueryDefinitionSchema,
  analyticalQueryLineageSchema,
  analyticalQueryProfileSchema,
  analyticalQueryResultSchema,
  analyticsColumnSchema,
  analyticsDatasetDescriptorSchema,
  datasetKeySchema,
  mosaicQueryResponseSchema,
  perspectiveAggregateOpSchema,
  perspectiveViewConfigSchema,
  perspectiveVirtualResponseSchema,
  resolveAnalyticalQueryDatasetKey,
  type AnalyticalBatchQueryRequest,
  type AnalyticalBatchQueryResponse,
  type AnalyticalColumnMeta,
  type AnalyticalFilter,
  type AnalyticalMeasure,
  type AnalyticalModelDescriptor,
  type AnalyticalModelId,
  type AnalyticalOrderBy,
  type AnalyticalQueryDefinition,
  type AnalyticalQueryLineage,
  type AnalyticalQueryProfile,
  type AnalyticalQueryResult,
  type DatasetKey,
} from './analytics.ts'
import { artifactSourceSchema } from './artifacts.ts'
import { computeJobKindSchema, computeJobStatusSchema, computeProviderKindSchema } from './compute-job.ts'
import { dataNatureSchema } from './data-policy.ts'
import { OPENUI_LIBRARY_VERSION } from './openui.ts'
import {
  actorFeedStatusSchema,
  retrievalItemKindSchema,
  retrievalProviderIdSchema,
  retrievalQueryModeSchema,
  retrievalScenarioSchema,
} from './retrieval.ts'

export {
  analyticalBatchQueryRequestSchema,
  analyticalBatchQueryResponseSchema,
  analyticalColumnMetaSchema,
  analyticalColumnNameSchema,
  analyticalFilterOpSchema,
  analyticalFilterSchema,
  analyticalFilterValueSchema,
  analyticalMeasureAggSchema,
  analyticalMeasureIdSchema,
  analyticalMeasureSchema,
  analyticalModelDescriptorSchema,
  analyticalModelIdSchema,
  analyticalOrderBySchema,
  analyticalQueryDefinitionSchema,
  analyticalQueryLineageSchema,
  analyticalQueryProfileSchema,
  analyticalQueryResultSchema,
  datasetKeySchema,
  resolveAnalyticalQueryDatasetKey,
  type AnalyticalBatchQueryRequest,
  type AnalyticalBatchQueryResponse,
  type AnalyticalColumnMeta,
  type AnalyticalFilter,
  type AnalyticalMeasure,
  type AnalyticalModelDescriptor,
  type AnalyticalModelId,
  type AnalyticalOrderBy,
  type AnalyticalQueryDefinition,
  type AnalyticalQueryLineage,
  type AnalyticalQueryProfile,
  type AnalyticalQueryResult,
  type DatasetKey,
}

export const APP_MANIFEST_SCHEMA_VERSION = 'clinmesh.app.v1' as const
export const APP_PACKAGE_SCHEMA_VERSION = 'clinmesh.app-package.v1' as const
export const APP_BRIDGE_PROTOCOL_VERSION = 'io.modelcontextprotocol/ui@sep-1865' as const
export const APP_BRIDGE_CHANNEL = 'clinmesh-app-bridge' as const

export const APP_BUDGETS = {
  maxPages: 12,
  maxBlocksPerPage: 24,
  maxQueries: 24,
  maxSourceFiles: 12,
  maxSourceBytes: 128 * 1024,
  maxCompiledBundleBytes: 512 * 1024,
  maxQueryLimit: ANALYTICS_MAX_QUERY_LIMIT,
  maxBatchQueries: ANALYTICS_MAX_BATCH_QUERIES,
  maxActionButtons: 12,
  maxDeclaredOperations: 16,
} as const

export const appSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/)
export const appIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/)
export const appRuntimeModeSchema = z.enum(['host-native', 'sandbox-tsx'])
export const appShareScopeSchema = z.enum(['built-in', 'personal', 'workspace'])
export const appVersionStatusSchema = z.enum(['draft', 'published', 'archived'])

// ── Composable Platform Capability Grants (Minimal-Privilege Defaults) ───────

export const APP_PLATFORM_CAPABILITY_KINDS = ['analytics', 'research', 'retrieval', 'compute'] as const
export const appPlatformCapabilityKindSchema = z.enum(APP_PLATFORM_CAPABILITY_KINDS)
export type AppPlatformCapabilityKind = z.infer<typeof appPlatformCapabilityKindSchema>

export const APP_RESEARCH_READ_SCOPES = ['projects', 'bundles', 'evidence', 'wiki', 'radar'] as const
export const appResearchReadScopeSchema = z.enum(APP_RESEARCH_READ_SCOPES)
export type AppResearchReadScope = z.infer<typeof appResearchReadScopeSchema>

export const APP_COMPUTE_READ_SCOPES = ['jobs', 'artifacts', 'logs'] as const
export const appComputeReadScopeSchema = z.enum(APP_COMPUTE_READ_SCOPES)
export type AppComputeReadScope = z.infer<typeof appComputeReadScopeSchema>

export const appAnalyticsCapabilitySchema = z.object({
  enabled: z.boolean().default(true),
  /** Empty array allows all role/policy-permitted datasets; non-empty restricts to explicit allowlist. */
  allowedDatasetKeys: z.array(datasetKeySchema).max(32).default([]),
  /** Default false; must be explicitly granted to execute Mosaic read-only SQL sandbox queries. */
  allowMosaicSql: z.boolean().default(false),
  /** When true, rejects simulated/mixed datasets and permits only `nature === 'observed'`. */
  requireObservedOnly: z.boolean().default(false),
}).strict()

export const appResearchCapabilitySchema = z.object({
  enabled: z.boolean().default(false),
  scopes: z.array(appResearchReadScopeSchema).max(5).default([]),
  allowedProjectIds: z.array(z.string().trim().min(1).max(128)).max(24).default([]),
}).strict()

export const appRetrievalCapabilitySchema = z.object({
  enabled: z.boolean().default(false),
  allowedModes: z.array(retrievalQueryModeSchema).max(3).default(['fast']),
  allowExternalProviders: z.boolean().default(false),
  allowedProviders: z.array(retrievalProviderIdSchema).max(16).default([]),
}).strict()

export const appComputeCapabilitySchema = z.object({
  enabled: z.boolean().default(false),
  /** Strictly read-only inspection scopes; job submission/cancellation/publication are forbidden from apps. */
  scopes: z.array(appComputeReadScopeSchema).max(3).default([]),
}).strict()

export const DEFAULT_APP_PLATFORM_CAPABILITIES = {
  analytics: {
    enabled: true,
    allowedDatasetKeys: [] as string[],
    allowMosaicSql: false,
    requireObservedOnly: false,
  },
  research: {
    enabled: false,
    scopes: [] as AppResearchReadScope[],
    allowedProjectIds: [] as string[],
  },
  retrieval: {
    enabled: false,
    allowedModes: ['fast' as const],
    allowExternalProviders: false,
    allowedProviders: [] as z.infer<typeof retrievalProviderIdSchema>[],
  },
  compute: {
    enabled: false,
    scopes: [] as AppComputeReadScope[],
  },
} as const

export const appPlatformCapabilitiesSchema = z.object({
  analytics: appAnalyticsCapabilitySchema.default(() => ({
    enabled: true,
    allowedDatasetKeys: [],
    allowMosaicSql: false,
    requireObservedOnly: false,
  })),
  research: appResearchCapabilitySchema.default(() => ({
    enabled: false,
    scopes: [],
    allowedProjectIds: [],
  })),
  retrieval: appRetrievalCapabilitySchema.default(() => ({
    enabled: false,
    allowedModes: ['fast' as const],
    allowExternalProviders: false,
    allowedProviders: [],
  })),
  compute: appComputeCapabilitySchema.default(() => ({
    enabled: false,
    scopes: [],
  })),
}).strict()
export type AppPlatformCapabilities = z.infer<typeof appPlatformCapabilitiesSchema>

export const appPlatformAvailabilitySchema = z.object({
  analytics: z.boolean(),
  research: z.boolean(),
  retrieval: z.boolean(),
  compute: z.boolean(),
}).strict()
export type AppPlatformAvailability = z.infer<typeof appPlatformAvailabilitySchema>

// ── Host-Native Declarative Blocks ──────────────────────────────────────────

export const appKpiItemSchema = z.object({
  label: z.string().min(1).max(80),
  field: z.string().min(1).max(128),
  unit: z.string().max(32).optional(),
  tone: z.enum(['default', 'info', 'success', 'warning', 'danger']).optional(),
  targetHint: z.string().max(80).optional(),
  format: z.enum(['number', 'percent', 'integer', 'text']).optional(),
}).strict()

export const appChartSeriesSchema = z.object({
  field: z.string().min(1).max(128),
  label: z.string().min(1).max(80),
  unit: z.string().max(32).optional(),
}).strict()

export const appChartRefLineSchema = z.object({
  value: z.number().finite(),
  label: z.string().min(1).max(80),
  tone: z.enum(['info', 'warning', 'danger', 'success']).optional(),
}).strict()

export const appTableColumnSchema = z.object({
  key: z.string().min(1).max(128),
  label: z.string().min(1).max(80),
  unit: z.string().max(32).optional(),
  align: z.enum(['left', 'right', 'center']).optional(),
  numeric: z.boolean().optional(),
}).strict()

export const appActionItemSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  kind: z.enum(['navigate-workspace', 'open-assistant', 'read-playbook', 'his-operation']),
  target: z.string().min(1).max(240),
  prompt: z.string().max(1_000).optional(),
  variant: z.enum(['default', 'secondary', 'outline']).optional(),
  description: z.string().max(240).optional(),
}).strict()

const pivotBlockSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal('pivot'),
  title: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
  model: analyticalModelIdSchema.optional(),
  datasetKey: datasetKeySchema.optional(),
  defaultRowDimension: analyticalColumnNameSchema,
  defaultColDimension: analyticalColumnNameSchema.optional(),
  defaultMeasure: analyticalMeasureSchema,
  allowedDimensions: z.array(analyticalColumnNameSchema).min(1).max(8),
  allowedMeasures: z.array(analyticalMeasureSchema).min(1).max(8),
}).strict().superRefine((val, ctx) => {
  if (val.model === undefined && val.datasetKey === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['datasetKey'],
      message: '透视表区块必须指定 model 或 datasetKey 之一。',
    })
  }
  if (val.model !== undefined && val.datasetKey !== undefined && val.model !== val.datasetKey) {
    ctx.addIssue({
      code: 'custom',
      path: ['datasetKey'],
      message: '透视表区块同时指定 model 与 datasetKey 时必须一致。',
    })
  }
})

export const datasetExplorerBlockSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal('dataset-explorer'),
  title: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
  datasetKey: datasetKeySchema,
  switchableDatasetKeys: z.array(datasetKeySchema).max(8).default([]),
  defaultView: z.enum(['table', 'perspective', 'chart', 'vegalite', 'mosaic']).default('perspective'),
  allowedViews: z.array(z.enum(['table', 'perspective', 'chart', 'vegalite', 'mosaic'])).min(1).max(5).default(['perspective', 'chart', 'table']),
  perspectiveConfig: perspectiveViewConfigSchema.optional(),
  chartConfig: z.object({
    kind: z.enum(['bar', 'line']),
    xField: analyticalColumnNameSchema,
    yField: analyticalColumnNameSchema,
    aggregate: perspectiveAggregateOpSchema.default('avg'),
    yUnit: z.string().max(32).optional(),
    referenceLines: z.array(appChartRefLineSchema).max(4).optional(),
  }).strict().optional(),
  vegaLiteSpec: z.object({
    mark: z.enum(['bar', 'line', 'point']),
    xField: analyticalColumnNameSchema,
    xType: z.enum(['nominal', 'ordinal', 'quantitative', 'temporal']).default('nominal'),
    yField: analyticalColumnNameSchema,
    yType: z.enum(['quantitative', 'nominal']).default('quantitative'),
    colorField: analyticalColumnNameSchema.optional(),
  }).strict().optional(),
  mosaicSql: z.string().trim().min(1).max(4_096).optional(),
  heightPx: z.number().int().min(220).max(900).default(380),
}).strict()

export const researchEvidenceBlockSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal('research-evidence'),
  title: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
  mode: z.enum(['evidence-list', 'bundle-summary', 'project-overview', 'wiki-notes']),
  query: z.string().max(256).optional(),
  reviewStatus: z.enum(['draft', 'reviewed', 'rejected']).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  experimentId: z.string().trim().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(30).default(8),
  showPicoDetails: z.boolean().default(true),
}).strict()

export const retrievalFeedBlockSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal('retrieval-feed'),
  title: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
  source: z.enum(['search', 'radar-feed', 'radar-digests']).default('search'),
  defaultQuery: z.string().max(256).optional(),
  allowUserQuery: z.boolean().default(true),
  mode: retrievalQueryModeSchema.default('fast'),
  scenario: retrievalScenarioSchema.default('clinical'),
  providers: z.array(retrievalProviderIdSchema).max(16).optional(),
  kinds: z.array(retrievalItemKindSchema).max(8).optional(),
  radarStatus: z.union([actorFeedStatusSchema, z.literal('all')]).default('all'),
  limit: z.number().int().min(1).max(30).default(8),
}).strict()

export const appBlockSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('kpi-grid'),
    title: z.string().min(1).max(160).optional(),
    queryId: z.string().min(1).max(64),
    items: z.array(appKpiItemSchema).min(1).max(8),
  }).strict(),
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('chart'),
    title: z.string().min(1).max(160),
    description: z.string().max(400).optional(),
    queryId: z.string().min(1).max(64),
    kind: z.enum(['line', 'bar']),
    xField: z.string().min(1).max(128),
    series: z.array(appChartSeriesSchema).min(1).max(4),
    yUnit: z.string().max(32).optional(),
    referenceLines: z.array(appChartRefLineSchema).max(4).optional(),
  }).strict(),
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('data-table'),
    title: z.string().min(1).max(160),
    description: z.string().max(400).optional(),
    queryId: z.string().min(1).max(64),
    columns: z.array(appTableColumnSchema).min(1).max(16),
    searchable: z.boolean().default(true),
    emptyText: z.string().max(160).optional(),
  }).strict(),
  pivotBlockSchema,
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('openui'),
    title: z.string().min(1).max(160),
    program: z.string().min(1).max(65_536),
    libraryVersion: z.string().min(1).max(64).default(OPENUI_LIBRARY_VERSION),
    sources: z.array(artifactSourceSchema).max(16).default([]),
    pinnedFromSessionId: z.string().max(120).optional(),
    pinnedFromCallId: z.string().max(120).optional(),
  }).strict(),
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('markdown'),
    title: z.string().min(1).max(160).optional(),
    tone: z.enum(['default', 'info', 'warning']).optional(),
    content: z.string().min(1).max(12_000),
  }).strict(),
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('action-bar'),
    title: z.string().min(1).max(160).optional(),
    actions: z.array(appActionItemSchema).min(1).max(APP_BUDGETS.maxActionButtons),
  }).strict(),
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('sandbox-tsx'),
    title: z.string().min(1).max(160),
    description: z.string().max(400).optional(),
    entryFile: z.string().regex(/^src\/[A-Za-z0-9_/-]+\.tsx$/).default('src/App.tsx'),
    minHeightPx: z.number().int().min(180).max(1_600).default(440),
  }).strict(),
  datasetExplorerBlockSchema,
  researchEvidenceBlockSchema,
  retrievalFeedBlockSchema,
])

export const appPageSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  title: z.string().min(1).max(80),
  description: z.string().max(300).optional(),
  icon: z.enum(['activity', 'chart', 'table', 'sparkles', 'book', 'code', 'shield', 'layers']).default('layers'),
  blocks: z.array(appBlockSchema).min(1).max(APP_BUDGETS.maxBlocksPerPage),
}).strict()

export const appDependenciesSchema = z.object({
  openUiLibraryVersion: z.string().min(1).max(64).default(OPENUI_LIBRARY_VERSION),
  hospitalPackMinVersion: z.string().max(64).optional(),
  datasetModels: z.array(analyticalModelIdSchema).max(12).default([]),
  catalogDatasets: z.array(datasetKeySchema).max(24).default([]),
  diseasePackSpecialties: z.array(z.string().min(1).max(64)).max(8).default([]),
  playbookIds: z.array(z.string().min(1).max(80)).max(12).default([]),
}).strict()

export const appSourceFilesSchema = z.record(
  z.string().regex(/^src\/[A-Za-z0-9_/-]+\.(?:tsx|ts|css)$/),
  z.string().max(APP_BUDGETS.maxSourceBytes),
)

export const appManifestSchema = z.object({
  schemaVersion: z.literal(APP_MANIFEST_SCHEMA_VERSION).default(APP_MANIFEST_SCHEMA_VERSION),
  slug: appSlugSchema,
  title: z.string().min(1).max(160),
  subtitle: z.string().max(240).optional(),
  description: z.string().max(1_500).default(''),
  specialty: z.string().min(1).max(64).default('general'),
  tags: z.array(z.string().min(1).max(40)).max(12).default([]),
  runtimeMode: appRuntimeModeSchema.default('host-native'),
  allowedRoles: z.array(z.string().min(1).max(64)).max(12).default([]),
  declaredOperations: z.array(z.string().min(1).max(120)).max(APP_BUDGETS.maxDeclaredOperations).default([]),
  capabilities: appPlatformCapabilitiesSchema.default(() => ({
    analytics: {
      enabled: true,
      allowedDatasetKeys: [],
      allowMosaicSql: false,
      requireObservedOnly: false,
    },
    research: {
      enabled: false,
      scopes: [],
      allowedProjectIds: [],
    },
    retrieval: {
      enabled: false,
      allowedModes: ['fast' as const],
      allowExternalProviders: false,
      allowedProviders: [],
    },
    compute: {
      enabled: false,
      scopes: [],
    },
  })),
  clinicalDisclaimer: z.string().min(1).max(400).default(
    '本临床分析应用仅用于仿真教学与辅助决策分析，不替代正式临床诊断、医嘱签发或生产医疗软件。',
  ),
  dependencies: appDependenciesSchema.default(() => ({
    openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
    datasetModels: [],
    catalogDatasets: [],
    diseasePackSpecialties: [],
    playbookIds: [],
  })),
  queries: z.array(analyticalQueryDefinitionSchema).max(APP_BUDGETS.maxQueries).default([]),
  pages: z.array(appPageSchema).min(1).max(APP_BUDGETS.maxPages),
}).strict()

// ── Runtime Composable Platform Proxy Contracts ─────────────────────────────

export const appPlatformAnalyticsOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('list-datasets'),
    nature: dataNatureSchema.optional(),
    query: z.string().trim().max(200).optional(),
  }).strict(),
  z.object({
    kind: z.literal('inspect-dataset'),
    datasetKey: datasetKeySchema,
  }).strict(),
  z.object({
    kind: z.literal('semantic'),
    queries: z.array(analyticalQueryDefinitionSchema).min(1).max(APP_BUDGETS.maxBatchQueries),
    includeProfile: z.boolean().default(false),
  }).strict(),
  z.object({
    kind: z.literal('perspective'),
    datasetKey: datasetKeySchema,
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
  }).strict(),
  z.object({
    kind: z.literal('mosaic'),
    datasetKey: datasetKeySchema,
    sql: z.string().trim().min(1).max(8_192),
    maxRows: z.number().int().min(1).max(2_000).default(500),
  }).strict(),
])

export const appPlatformAnalyticsRequestSchema = z.object({
  versionNumber: z.number().int().positive().optional(),
  operation: appPlatformAnalyticsOperationSchema,
}).strict()
export type AppPlatformAnalyticsRequest = z.infer<typeof appPlatformAnalyticsRequestSchema>

export const appPlatformAnalyticsResponseSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('list-datasets'),
    datasets: z.array(analyticsDatasetDescriptorSchema),
  }).strict(),
  z.object({
    kind: z.literal('inspect-dataset'),
    dataset: analyticsDatasetDescriptorSchema.extend({
      license: z.string().optional(),
      attribution: z.string().optional(),
      columns: z.array(analyticsColumnSchema),
    }),
  }).strict(),
  z.object({
    kind: z.literal('semantic'),
    batch: analyticalBatchQueryResponseSchema,
  }).strict(),
  z.object({
    kind: z.literal('perspective'),
    result: perspectiveVirtualResponseSchema,
  }).strict(),
  z.object({
    kind: z.literal('mosaic'),
    result: mosaicQueryResponseSchema,
  }).strict(),
])
export type AppPlatformAnalyticsResponse = z.infer<typeof appPlatformAnalyticsResponseSchema>

export const appPlatformResearchOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('projects.list'),
  }).strict(),
  z.object({
    kind: z.literal('projects.detail'),
    projectId: z.string().trim().min(1).max(128),
  }).strict(),
  z.object({
    kind: z.literal('bundles.summary'),
    experimentId: z.string().trim().min(1).max(128),
  }).strict(),
  z.object({
    kind: z.literal('evidence.list'),
    paperId: z.string().trim().min(1).max(256).optional(),
    reviewStatus: z.enum(['draft', 'reviewed', 'rejected']).optional(),
    query: z.string().trim().max(256).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }).strict(),
  z.object({
    kind: z.literal('wiki.list'),
    query: z.string().trim().max(256).optional(),
    limit: z.number().int().min(1).max(30).default(12),
  }).strict(),
  z.object({
    kind: z.literal('wiki.get'),
    slug: z.string().trim().min(1).max(128),
  }).strict(),
  z.object({
    kind: z.literal('radar.feed'),
    status: z.union([actorFeedStatusSchema, z.literal('all')]).default('all'),
    limit: z.number().int().min(1).max(50).default(15),
  }).strict(),
  z.object({
    kind: z.literal('radar.digests'),
    limit: z.number().int().min(1).max(20).default(10),
  }).strict(),
])

export const appPlatformResearchRequestSchema = z.object({
  versionNumber: z.number().int().positive().optional(),
  operation: appPlatformResearchOperationSchema,
}).strict()
export type AppPlatformResearchRequest = z.infer<typeof appPlatformResearchRequestSchema>

export const appPlatformResearchResponseSchema = z.object({
  kind: z.string(),
  clinicalFirewallNotice: z.literal('exploratory-research-only'),
  data: z.unknown(),
}).strict()
export type AppPlatformResearchResponse = z.infer<typeof appPlatformResearchResponseSchema>

export const appPlatformRetrievalOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('search'),
    query: z.string().trim().min(1).max(512),
    mode: retrievalQueryModeSchema.default('fast'),
    scenario: retrievalScenarioSchema.default('clinical'),
    providers: z.array(retrievalProviderIdSchema).max(16).optional(),
    kinds: z.array(retrievalItemKindSchema).max(8).optional(),
    limit: z.number().int().min(1).max(30).default(10),
  }).strict(),
  z.object({
    kind: z.literal('get-section'),
    itemId: z.string().trim().min(1).max(256),
    locator: z.string().trim().min(1).max(256).optional(),
  }).strict(),
])

export const appPlatformRetrievalRequestSchema = z.object({
  versionNumber: z.number().int().positive().optional(),
  operation: appPlatformRetrievalOperationSchema,
}).strict()
export type AppPlatformRetrievalRequest = z.infer<typeof appPlatformRetrievalRequestSchema>

export const appPlatformRetrievalResponseSchema = z.object({
  kind: z.enum(['search', 'get-section']),
  sanitizedQuery: z.string().optional(),
  data: z.unknown(),
}).strict()
export type AppPlatformRetrievalResponse = z.infer<typeof appPlatformRetrievalResponseSchema>

export const appPlatformComputeOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('jobs.list'),
    status: computeJobStatusSchema.optional(),
    kindFilter: computeJobKindSchema.optional(),
    providerKind: computeProviderKindSchema.optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }).strict(),
  z.object({
    kind: z.literal('jobs.detail'),
    jobId: z.string().trim().min(1).max(128),
  }).strict(),
  z.object({
    kind: z.literal('jobs.logs'),
    jobId: z.string().trim().min(1).max(128),
    cursor: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(80),
    stream: z.enum(['combined', 'stdout', 'stderr']).default('combined'),
  }).strict(),
])

export const appPlatformComputeRequestSchema = z.object({
  versionNumber: z.number().int().positive().optional(),
  operation: appPlatformComputeOperationSchema,
}).strict()
export type AppPlatformComputeRequest = z.infer<typeof appPlatformComputeRequestSchema>

export const appPlatformComputeResponseSchema = z.object({
  kind: z.enum(['jobs.list', 'jobs.detail', 'jobs.logs']),
  data: z.unknown(),
}).strict()
export type AppPlatformComputeResponse = z.infer<typeof appPlatformComputeResponseSchema>

// ── Validation, Telemetry, Versioning & Packaging ───────────────────────────

export const appValidationSeveritySchema = z.enum(['error', 'warning', 'info'])

export const appValidationIssueSchema = z.object({
  severity: appValidationSeveritySchema,
  category: z.enum(['schema', 'security', 'query', 'openui', 'tsx', 'permissions', 'impact']),
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(500),
  path: z.string().max(160).optional(),
}).strict()

export const appVersionDiffItemSchema = z.object({
  section: z.enum(['metadata', 'pages', 'queries', 'permissions', 'source', 'dependencies']),
  kind: z.enum(['added', 'removed', 'changed']),
  summary: z.string().min(1).max(300),
}).strict()

export const appImpactWarningSchema = z.object({
  dependencyKind: z.enum(['openui-library', 'dataset-model', 'catalog-dataset', 'platform-module', 'disease-pack', 'playbook', 'operation']),
  dependencyId: z.string().min(1).max(256),
  status: z.enum(['ok', 'degraded', 'broken']),
  message: z.string().min(1).max(400),
}).strict()

export const appValidationReportSchema = z.object({
  ok: z.boolean(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  checkedAt: z.iso.datetime({ offset: true }),
  issues: z.array(appValidationIssueSchema),
  impact: z.array(appImpactWarningSchema),
  diffFromPublished: z.array(appVersionDiffItemSchema),
  effectiveAllowedOperations: z.array(z.string()),
}).strict()

export const appTelemetrySummarySchema = z.object({
  appId: appIdSchema,
  totalViews: z.number().int().nonnegative(),
  totalQueries: z.number().int().nonnegative(),
  queryErrorCount: z.number().int().nonnegative(),
  queryErrorRate: z.number().min(0).max(1),
  avgQueryDurationMs: z.number().nonnegative(),
  renderErrorCount: z.number().int().nonnegative(),
  agentEditCount: z.number().int().nonnegative(),
  rollbackCount: z.number().int().nonnegative(),
  lastViewedAt: z.string().nullable(),
}).strict()

export const appVersionSummarySchema = z.object({
  versionId: z.string().min(1).max(120),
  appId: appIdSchema,
  versionNumber: z.number().int().positive(),
  status: appVersionStatusSchema,
  changeSummary: z.string().max(400),
  contentHash: z.string().min(16).max(128),
  authoredByActorId: z.string().min(1).max(120),
  authoredByKind: z.enum(['human', 'agent', 'system']),
  hasCompiledBundle: z.boolean(),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
}).strict()

export const appSummarySchema = z.object({
  appId: appIdSchema,
  workspaceId: z.string().min(1).max(120),
  slug: appSlugSchema,
  title: z.string().min(1).max(160),
  subtitle: z.string().max(240).optional(),
  description: z.string().max(1_500),
  specialty: z.string().min(1).max(64),
  tags: z.array(z.string()),
  runtimeMode: appRuntimeModeSchema,
  shareScope: appShareScopeSchema,
  ownerActorId: z.string().min(1).max(120),
  allowedRoles: z.array(z.string()),
  forkedFromAppId: z.string().nullable(),
  publishedVersionNumber: z.number().int().nonnegative(),
  latestVersionNumber: z.number().int().positive(),
  hasUnpublishedDraft: z.boolean(),
  pageCount: z.number().int().positive(),
  queryCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()

export const appDetailResponseSchema = z.object({
  app: appSummarySchema,
  activeVersion: appVersionSummarySchema,
  manifest: appManifestSchema,
  sourceFiles: appSourceFilesSchema,
  compiledBundleHtml: z.string().nullable(),
  versions: z.array(appVersionSummarySchema),
  validation: appValidationReportSchema,
  telemetry: appTelemetrySummarySchema,
  matchedDiseasePacks: z.array(z.object({
    id: z.string(),
    titleZh: z.string(),
    specialty: z.string(),
    version: z.string(),
    status: z.string(),
  }).strict()),
  platformAvailability: appPlatformAvailabilitySchema.optional(),
  canEdit: z.boolean(),
  canPublishPersonal: z.boolean(),
  canPublishWorkspace: z.boolean(),
}).strict()

export const appPackagePayloadSchema = z.object({
  schemaVersion: z.literal(APP_PACKAGE_SCHEMA_VERSION),
  packKind: z.literal('app-package'),
  packId: appSlugSchema,
  version: z.string().min(1).max(64),
  exportedAt: z.iso.datetime({ offset: true }),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  containsClinicalRowData: z.literal(false),
  containsCaseTruth: z.literal(false),
  manifest: appManifestSchema,
  sourceFiles: appSourceFilesSchema.default({}),
  provenance: z.object({
    exportedFromWorkspaceId: z.string().min(1).max(120),
    sourceAppId: appIdSchema,
    sourceVersionNumber: z.number().int().positive(),
    runtimeMode: appRuntimeModeSchema,
  }).strict(),
}).strict()

export const appPackageImportPreflightRequestSchema = z.object({
  packageJson: z.unknown(),
}).strict()

export const appPackageImportPreflightResponseSchema = z.object({
  ok: z.boolean(),
  checksumValid: z.boolean(),
  forcedLandingScope: z.literal('personal'),
  strippedProtectedFields: z.array(z.string()),
  manifestSummary: z.object({
    slug: z.string(),
    title: z.string(),
    specialty: z.string(),
    runtimeMode: appRuntimeModeSchema,
    pageCount: z.number().int().nonnegative(),
    queryCount: z.number().int().nonnegative(),
    sourceFileCount: z.number().int().nonnegative(),
    declaredOperations: z.array(z.string()),
  }).strict().nullable(),
  validation: appValidationReportSchema,
}).strict()

export const appPackageImportConfirmRequestSchema = z.object({
  packageJson: z.unknown(),
  titleOverride: z.string().min(1).max(160).optional(),
}).strict()

export const createAppRequestSchema = z.object({
  title: z.string().min(1).max(160),
  slug: appSlugSchema.optional(),
  specialty: z.string().min(1).max(64).default('general'),
  runtimeMode: appRuntimeModeSchema.default('host-native'),
  manifest: appManifestSchema.optional(),
  sourceFiles: appSourceFilesSchema.optional(),
  changeSummary: z.string().max(400).optional(),
}).strict()

export const forkAppRequestSchema = z.object({
  title: z.string().min(1).max(160).optional(),
  slug: appSlugSchema.optional(),
}).strict()

export const saveAppDraftRequestSchema = z.object({
  manifest: appManifestSchema,
  sourceFiles: appSourceFilesSchema.optional(),
  changeSummary: z.string().max(400).default('更新应用草稿'),
  authoredByKind: z.enum(['human', 'agent']).default('human'),
  compileTsx: z.boolean().default(false),
}).strict()

export const publishAppRequestSchema = z.object({
  versionNumber: z.number().int().positive().optional(),
  shareScope: z.enum(['personal', 'workspace']).default('personal'),
  allowedRoles: z.array(z.string().min(1).max(64)).max(12).optional(),
}).strict()

export const rollbackAppRequestSchema = z.object({
  targetVersionNumber: z.number().int().positive(),
  reason: z.string().max(300).optional(),
}).strict()

export const compileAppTsxRequestSchema = z.object({
  entryFile: z.string().regex(/^src\/[A-Za-z0-9_/-]+\.tsx$/).default('src/App.tsx'),
  sourceFiles: appSourceFilesSchema,
}).strict()

export const compileAppTsxResponseSchema = z.object({
  ok: z.boolean(),
  bundleHtml: z.string().nullable(),
  bundleBytes: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  diagnostics: z.array(appValidationIssueSchema),
}).strict()

export const pinOpenUiToAppRequestSchema = z.object({
  appId: appIdSchema,
  pageId: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(160),
  program: z.string().min(1).max(65_536),
  libraryVersion: z.string().min(1).max(64).default(OPENUI_LIBRARY_VERSION),
  sources: z.array(artifactSourceSchema).max(16).default([]),
  sessionId: z.string().max(120).optional(),
  callId: z.string().max(120).optional(),
}).strict()

export const appTelemetryEventRequestSchema = z.object({
  versionNumber: z.number().int().positive().optional(),
  eventKind: z.enum(['view', 'render_error', 'export_offline', 'export_package']),
  durationMs: z.number().nonnegative().max(120_000).optional(),
  errorCode: z.string().max(80).optional(),
}).strict()

export const appSourceExportResponseSchema = z.object({
  appId: appIdSchema,
  slug: appSlugSchema,
  versionNumber: z.number().int().positive(),
  exportedAt: z.iso.datetime({ offset: true }),
  files: z.record(z.string(), z.string()),
  graduationChecklist: z.array(z.string()),
}).strict()

export const clinicalPlaybookSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.enum(['clinical-workflow', 'app-builder', 'specialty-analytics', 'governance']),
  specialty: z.string(),
  summary: z.string(),
  content: z.string(),
}).strict()

export type AppRuntimeMode = z.infer<typeof appRuntimeModeSchema>
export type AppShareScope = z.infer<typeof appShareScopeSchema>
export type AppVersionStatus = z.infer<typeof appVersionStatusSchema>
export type AppBlock = z.infer<typeof appBlockSchema>
export type AppPage = z.infer<typeof appPageSchema>
export type AppManifest = z.infer<typeof appManifestSchema>
export type AppImpactWarning = z.infer<typeof appImpactWarningSchema>
export type AppVersionDiffItem = z.infer<typeof appVersionDiffItemSchema>
export type AppTelemetryEventRequest = z.infer<typeof appTelemetryEventRequestSchema>
export type AppValidationIssue = z.infer<typeof appValidationIssueSchema>
export type AppValidationReport = z.infer<typeof appValidationReportSchema>
export type AppTelemetrySummary = z.infer<typeof appTelemetrySummarySchema>
export type AppVersionSummary = z.infer<typeof appVersionSummarySchema>
export type AppSummary = z.infer<typeof appSummarySchema>
export type AppDetailResponse = z.infer<typeof appDetailResponseSchema>
export type AppPackagePayload = z.infer<typeof appPackagePayloadSchema>
export type AppPackageImportPreflightResponse = z.infer<typeof appPackageImportPreflightResponseSchema>
export type CompileAppTsxResponse = z.infer<typeof compileAppTsxResponseSchema>
export type AppSourceExportResponse = z.infer<typeof appSourceExportResponseSchema>
export type ClinicalPlaybookSummary = z.infer<typeof clinicalPlaybookSummarySchema>
