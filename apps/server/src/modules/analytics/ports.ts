import type {
  ListAnalyticsDatasetsResponse,
  MaterializeSyntheticBenchmarkRequest,
  MaterializeSyntheticBenchmarkResponse,
  MosaicQueryRequest,
  MosaicQueryResponse,
  PerspectiveVirtualRequest,
  PerspectiveVirtualResponse,
} from '@clinmesh/contracts/analytics'
import type {
  AnalyticalBatchQueryResponse,
  AnalyticalModelDescriptor,
  AnalyticalQueryDefinition,
} from '@clinmesh/contracts/applications'
import { createPortToken, type PortToken } from '../../kernel/index.ts'
import type { HisLiveModelId } from './domain/semantic-compiler.ts'

export {
  AnalyticsError,
  type AnalyticsErrorStatus,
} from './domain/errors.ts'
export { ANALYTICS_ALLOWED_ROLES } from './domain/roles.ts'
export {
  isBuiltInSemanticModelId,
  resolveDatasetKeyToTarget,
} from './domain/dataset-key.ts'
export {
  compileAnalyticalQueryToDuckDbSql,
  compileAnalyticalQueryToDuckDbSqlForSpec,
  computeConsolidationKey,
  evaluateAnalyticalQueryInMemory,
  HIS_LIVE_MODEL_IDS,
  isHisLiveModelId,
  SEMANTIC_MODEL_SPECS,
  SemanticCompileError,
  sortAnalyticalRows,
  type CompiledSemanticQuery,
  type DynamicSemanticModelSpec,
  type HisLiveModelId,
  type SemanticModelSpec,
} from './domain/semantic-compiler.ts'
export {
  MosaicSqlGuardError,
  validateMosaicSandboxSql,
  type MosaicSqlGuardErrorCode,
  type ValidatedMosaicSql,
} from './domain/mosaic-sql-guard.ts'
export {
  compilePerspectiveViewToDuckDbSql,
  evaluatePerspectiveViewInMemory,
  PerspectiveCompileError,
  type CompiledPerspectiveView,
} from './domain/perspective-view-compiler.ts'

export interface AnalyticsActorContext {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly displayName?: string
}

export interface HisLiveRowRecord {
  readonly [key: string]: string | number | boolean | null
}

export interface HisModelWatermark {
  readonly rowCount: number
  readonly totalRows: number
  readonly maxUpdated: string
  readonly sumVersion: number
}

/**
 * Strictly read-only cross-module adapter implemented in `apps/server/src/composition/analytics-read-adapter.ts`.
 * Provides Epoch-scoped live HIS projections and monotonic watermark metadata for zero-parse cache hits.
 * Hard-isolated from `scenario_hidden_fact` and `synthetic_case_truth`.
 */
export interface AnalyticsReadPort {
  readHisModelRows(
    scope: { readonly workspaceId: string; readonly epoch: string },
    model: HisLiveModelId,
  ): readonly HisLiveRowRecord[]
  getHisModelWatermark?(
    scope: { readonly workspaceId: string; readonly epoch: string },
    model: HisLiveModelId,
  ): HisModelWatermark
}

export interface PerspectiveVirtualExecutionResult {
  readonly response: PerspectiveVirtualResponse
  readonly arrowIpcBytes?: Uint8Array
}

export interface MosaicQueryExecutionResult {
  readonly response: MosaicQueryResponse
  readonly arrowIpcBytes?: Uint8Array
}

export interface AnalyticsSearchDatasetsResult {
  readonly assets: readonly {
    readonly assetId: string
    readonly version: string
    readonly title: string
    readonly description?: string | undefined
    readonly category: string
    readonly packKind: string
    readonly classification: string
    readonly nature: string
    readonly storageFormat: string
  }[]
  readonly datasets: readonly {
    readonly datasetKey: string
    readonly sourceKind: string
    readonly title: string
    readonly nature: string
    readonly classification: string
    readonly rowCountEstimate?: number | undefined
    readonly format?: string | undefined
    readonly columnCount: number
  }[]
}

export interface AnalyticsInspectDatasetResult {
  readonly kind: 'catalog-asset' | 'semantic-model'
  readonly datasetKey: string
  readonly title: string
  readonly description?: string | undefined
  readonly nature: string
  readonly classification: string
  readonly license?: string | undefined
  readonly attribution?: string | undefined
  readonly storageFormat?: string | undefined
  readonly usagePolicy?: unknown
  readonly columns: readonly {
    readonly name: string
    readonly type: string
    readonly label?: string | undefined
  }[]
  readonly upstreamLineage?: readonly string[] | undefined
  readonly downstreamLineage?: readonly string[] | undefined
}

export interface AnalyticsPort {
  listModels(actor: AnalyticsActorContext): Promise<readonly AnalyticalModelDescriptor[]>
  listDatasets(actor: AnalyticsActorContext): Promise<ListAnalyticsDatasetsResponse>
  executeBatch(
    actor: AnalyticsActorContext,
    input: {
      readonly queries: readonly AnalyticalQueryDefinition[]
      readonly includeProfile?: boolean | undefined
    },
  ): Promise<AnalyticalBatchQueryResponse>
  executePerspectiveVirtual(
    actor: AnalyticsActorContext,
    request: PerspectiveVirtualRequest,
    options?: { readonly wantBinaryArrow?: boolean },
  ): Promise<PerspectiveVirtualExecutionResult>
  executeMosaicQuery(
    actor: AnalyticsActorContext,
    request: MosaicQueryRequest,
    options?: { readonly wantBinaryArrow?: boolean },
  ): Promise<MosaicQueryExecutionResult>
  materializeSyntheticBenchmark(
    actor: AnalyticsActorContext,
    request: MaterializeSyntheticBenchmarkRequest,
  ): Promise<MaterializeSyntheticBenchmarkResponse>
  ensureSpecialtyCohortsReady(options?: {
    readonly allowNetworkFetch?: boolean
    readonly forceRefresh?: boolean
  }): Promise<readonly AnalyticalModelDescriptor[]>
  getAvailableModelIds(): ReadonlySet<string>
  searchDatasets(
    actor: AnalyticsActorContext,
    input: {
      readonly query?: string | undefined
      readonly category?: string | undefined
      readonly nature?: string | undefined
      readonly classification?: string | undefined
      readonly limit?: number | undefined
    },
  ): Promise<AnalyticsSearchDatasetsResult>
  inspectDataset(
    actor: AnalyticsActorContext,
    input: {
      readonly datasetKey?: string | undefined
      readonly assetId?: string | undefined
      readonly version?: string | undefined
      readonly modelId?: string | undefined
    },
  ): Promise<AnalyticsInspectDatasetResult>
  profileAsset(
    actor: AnalyticsActorContext,
    input: {
      readonly assetId: string
      readonly version?: string | undefined
      readonly forceRefresh?: boolean | undefined
    },
  ): Promise<unknown>
  profileDataset(
    actor: AnalyticsActorContext,
    datasetKey: string,
    options?: { readonly forceRefresh?: boolean | undefined },
  ): Promise<unknown>
  close(): Promise<void>
}

export const ANALYTICS_PORT: PortToken<AnalyticsPort> = createPortToken<AnalyticsPort>(
  'analytics.gateway',
  {
    owner: 'analytics',
    description: 'Shared DuckDB Neo Analytics Gateway (read/write separation, watermark cache, Semantic Compiler, Perspective Virtual Server, Mosaic sandbox)',
  },
)
