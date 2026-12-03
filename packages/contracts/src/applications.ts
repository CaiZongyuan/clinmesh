import { z } from 'zod'
import { artifactSourceSchema } from './artifacts.ts'
import { OPENUI_LIBRARY_VERSION } from './openui.ts'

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
  maxQueryLimit: 500,
  maxBatchQueries: 12,
  maxActionButtons: 12,
  maxDeclaredOperations: 16,
} as const

export const appSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/)
export const appIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/)
export const appRuntimeModeSchema = z.enum(['host-native', 'sandbox-tsx'])
export const appShareScopeSchema = z.enum(['built-in', 'personal', 'workspace'])
export const appVersionStatusSchema = z.enum(['draft', 'published', 'archived'])

export const analyticalModelIdSchema = z.enum([
  'his_encounters',
  'his_observations',
  'his_diagnoses',
  'his_medications',
  'specialty_diabetes_cohort',
  'specialty_cardiovascular_cohort',
  'specialty_ckd_cohort',
])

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
  field: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  op: analyticalFilterOpSchema,
  value: analyticalFilterValueSchema.optional(),
}).strict()

export const analyticalMeasureSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  label: z.string().min(1).max(120),
  agg: analyticalMeasureAggSchema,
  field: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
  /** For `ratio` measures: deterministic SUM(numerator) / NULLIF(SUM(denominator), 0). */
  numeratorField: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
  denominatorField: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
  /** Optional condition for conditional rate/ratio numerator (e.g. `hba1c_pct < 7.0`). */
  numeratorEquals: z.union([z.string().max(120), z.number().finite(), z.boolean()]).optional(),
  numeratorThresholdOp: z.enum(['lt', 'lte', 'gt', 'gte']).optional(),
  numeratorThresholdValue: z.number().finite().optional(),
  unit: z.string().max(32).optional(),
  precision: z.number().int().min(0).max(4).optional(),
}).strict()

export const analyticalOrderBySchema = z.object({
  field: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  direction: z.enum(['asc', 'desc']).default('desc'),
}).strict()

export const analyticalQueryDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  title: z.string().min(1).max(160),
  description: z.string().max(500).optional(),
  model: analyticalModelIdSchema,
  dimensions: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(6).default([]),
  measures: z.array(analyticalMeasureSchema).max(12).default([]),
  selectFields: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(20).optional(),
  filters: z.array(analyticalFilterSchema).max(16).default([]),
  orderBy: z.array(analyticalOrderBySchema).max(4).default([]),
  limit: z.number().int().min(1).max(APP_BUDGETS.maxQueryLimit).default(100),
}).strict()

export const appKpiItemSchema = z.object({
  label: z.string().min(1).max(80),
  field: z.string().min(1).max(64),
  unit: z.string().max(32).optional(),
  tone: z.enum(['default', 'info', 'success', 'warning', 'danger']).optional(),
  targetHint: z.string().max(80).optional(),
  format: z.enum(['number', 'percent', 'integer', 'text']).optional(),
}).strict()

export const appChartSeriesSchema = z.object({
  field: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  unit: z.string().max(32).optional(),
}).strict()

export const appChartRefLineSchema = z.object({
  value: z.number().finite(),
  label: z.string().min(1).max(80),
  tone: z.enum(['info', 'warning', 'danger', 'success']).optional(),
}).strict()

export const appTableColumnSchema = z.object({
  key: z.string().min(1).max(64),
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
    xField: z.string().min(1).max(64),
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
  z.object({
    id: z.string().min(1).max(64),
    type: z.literal('pivot'),
    title: z.string().min(1).max(160),
    description: z.string().max(400).optional(),
    model: analyticalModelIdSchema,
    defaultRowDimension: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    defaultColDimension: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
    defaultMeasure: analyticalMeasureSchema,
    allowedDimensions: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).min(1).max(8),
    allowedMeasures: z.array(analyticalMeasureSchema).min(1).max(8),
  }).strict(),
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
  clinicalDisclaimer: z.string().min(1).max(400).default(
    '本临床分析应用仅用于仿真教学与辅助决策分析，不替代正式临床诊断、医嘱签发或生产医疗软件。',
  ),
  dependencies: appDependenciesSchema.default({
    openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
    datasetModels: [],
    diseasePackSpecialties: [],
    playbookIds: [],
  }),
  queries: z.array(analyticalQueryDefinitionSchema).max(APP_BUDGETS.maxQueries).default([]),
  pages: z.array(appPageSchema).min(1).max(APP_BUDGETS.maxPages),
}).strict()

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
  dependencyKind: z.enum(['openui-library', 'dataset-model', 'disease-pack', 'playbook', 'operation']),
  dependencyId: z.string().min(1).max(120),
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
  canEdit: z.boolean(),
  canPublishPersonal: z.boolean(),
  canPublishWorkspace: z.boolean(),
}).strict()

export const analyticalColumnMetaSchema = z.object({
  name: z.string(),
  type: z.enum(['string', 'number', 'boolean', 'date']),
  label: z.string(),
  unit: z.string().optional(),
  description: z.string().optional(),
  isDimension: z.boolean(),
  isMetric: z.boolean(),
}).strict()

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

export const analyticalQueryLineageSchema = z.object({
  model: analyticalModelIdSchema,
  sourceKind: z.enum(['his-live-view', 'duckdb-lakehouse-cohort']),
  tableName: z.string(),
  workspaceId: z.string(),
  epoch: z.string(),
  snapshotId: z.string(),
  classification: z.enum(['synthetic', 'public-deidentified']),
  license: z.string(),
  attribution: z.string(),
  executedAt: z.iso.datetime({ offset: true }),
}).strict()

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

export const analyticalQueryResultSchema = z.object({
  queryId: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  lineage: analyticalQueryLineageSchema,
  profile: analyticalQueryProfileSchema,
}).strict()

export const analyticalBatchQueryRequestSchema = z.object({
  queries: z.array(analyticalQueryDefinitionSchema).min(1).max(APP_BUDGETS.maxBatchQueries),
  includeProfile: z.boolean().default(false),
  appId: appIdSchema.optional(),
}).strict()

export const analyticalBatchQueryResponseSchema = z.object({
  results: z.record(z.string(), analyticalQueryResultSchema),
  totalDurationMs: z.number().nonnegative(),
  physicalScans: z.number().int().nonnegative(),
  requestedQueries: z.number().int().positive(),
  cacheHits: z.number().int().nonnegative(),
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
export type AnalyticalModelId = z.infer<typeof analyticalModelIdSchema>
export type AnalyticalMeasure = z.infer<typeof analyticalMeasureSchema>
export type AnalyticalFilter = z.infer<typeof analyticalFilterSchema>
export type AnalyticalQueryDefinition = z.infer<typeof analyticalQueryDefinitionSchema>
export type AppBlock = z.infer<typeof appBlockSchema>
export type AppPage = z.infer<typeof appPageSchema>
export type AppManifest = z.infer<typeof appManifestSchema>
export type AnalyticalColumnMeta = z.infer<typeof analyticalColumnMetaSchema>
export type AppImpactWarning = z.infer<typeof appImpactWarningSchema>
export type AppVersionDiffItem = z.infer<typeof appVersionDiffItemSchema>
export type AppTelemetryEventRequest = z.infer<typeof appTelemetryEventRequestSchema>
export type AppValidationIssue = z.infer<typeof appValidationIssueSchema>
export type AppValidationReport = z.infer<typeof appValidationReportSchema>
export type AppTelemetrySummary = z.infer<typeof appTelemetrySummarySchema>
export type AppVersionSummary = z.infer<typeof appVersionSummarySchema>
export type AppSummary = z.infer<typeof appSummarySchema>
export type AppDetailResponse = z.infer<typeof appDetailResponseSchema>
export type AnalyticalModelDescriptor = z.infer<typeof analyticalModelDescriptorSchema>
export type AnalyticalQueryResult = z.infer<typeof analyticalQueryResultSchema>
export type AnalyticalBatchQueryResponse = z.infer<typeof analyticalBatchQueryResponseSchema>
export type AppPackagePayload = z.infer<typeof appPackagePayloadSchema>
export type AppPackageImportPreflightResponse = z.infer<typeof appPackageImportPreflightResponseSchema>
export type CompileAppTsxResponse = z.infer<typeof compileAppTsxResponseSchema>
export type AppSourceExportResponse = z.infer<typeof appSourceExportResponseSchema>
export type ClinicalPlaybookSummary = z.infer<typeof clinicalPlaybookSummarySchema>
