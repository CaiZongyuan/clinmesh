import {
  listAnalyticsDatasetsResponseSchema,
  type AnalyticsColumn,
  type AnalyticsDatasetDescriptor,
  type ListAnalyticsDatasetsResponse,
  type MaterializeSyntheticBenchmarkRequest,
  type MaterializeSyntheticBenchmarkResponse,
  type MosaicQueryRequest,
  type PerspectiveVirtualRequest,
} from '@clinmesh/contracts/analytics'
import {
  analyticalModelIdSchema,
  type AnalyticalBatchQueryResponse,
  type AnalyticalModelDescriptor,
  type AnalyticalQueryDefinition,
} from '@clinmesh/contracts/applications'
import {
  assetCategorySchema,
  dataClassificationSchema,
} from '@clinmesh/contracts/data-foundation'
import { dataNatureSchema } from '@clinmesh/contracts/data-policy'
import { profileableDatasetFormatSchema } from '@clinmesh/contracts/data-sources'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { inferEffectiveDataNature } from '@clinmesh/data-foundation/policy-evaluator'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import { AnalyticsError } from '../domain/errors.ts'
import { ANALYTICS_ALLOWED_ROLES } from '../domain/roles.ts'
import { SEMANTIC_MODEL_SPECS, SemanticCompileError } from '../domain/semantic-compiler.ts'
import { AnalyticsQueryEngine } from '../infra/analytics-query-engine.ts'
import type {
  AnalyticsActorContext,
  AnalyticsInspectDatasetResult,
  AnalyticsPort,
  AnalyticsReadPort,
  AnalyticsSearchDatasetsResult,
  MosaicQueryExecutionResult,
  PerspectiveVirtualExecutionResult,
} from '../ports.ts'

export { ANALYTICS_ALLOWED_ROLES }

export function assertAnalyticsRoleAllowed(actor: AnalyticsActorContext): void {
  if (!ANALYTICS_ALLOWED_ROLES.has(actor.roleCode)) {
    throw new AnalyticsError(
      'ANALYTICS_FORBIDDEN',
      `当前角色 "${actor.roleCode}" 无权访问共享分析网关（仅临床医护、病案、药学、医保与管理员可访问）。`,
      403,
    )
  }
}

export function assertAnalyticsAdminRole(actor: AnalyticsActorContext): void {
  if (actor.roleCode !== 'administrator') {
    throw new AnalyticsError(
      'ANALYTICS_ADMIN_ONLY',
      '该分析基准物化操作仅限管理员（administrator）执行。',
      403,
    )
  }
}

function mapContractFieldTypeToAnalyticsType(fieldType: string): AnalyticsColumn['type'] {
  if (fieldType === 'number' || fieldType === 'integer') return 'number'
  if (fieldType === 'boolean') return 'boolean'
  if (fieldType === 'date' || fieldType === 'datetime') return 'date'
  return 'string'
}

function parseBenchmarkRowCountFromSnapshotId(snapshotId: string | undefined): number | undefined {
  if (snapshotId === undefined) return undefined
  const match = /^rows:(\d+):seed:/.exec(snapshotId)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

export interface AnalyticsServiceOptions {
  readonly runtimeDataDir: string
  readonly dataDir?: string | undefined
  readonly catalogStore?: DataCatalogStore | undefined
  readonly blobStore?: BlobStorePort | undefined
  readonly dataGovernance?: DataGovernancePort | undefined
  readonly readPort: AnalyticsReadPort
  readonly protectedPaths?: readonly string[] | undefined
  readonly maxConcurrentReads?: number | undefined
  readonly mosaicTimeoutMs?: number | undefined
}

export class AnalyticsService implements AnalyticsPort {
  readonly #engine: AnalyticsQueryEngine
  readonly #catalogStore: DataCatalogStore | undefined
  readonly #dataGovernance: DataGovernancePort | undefined

  constructor(options: AnalyticsServiceOptions) {
    this.#catalogStore = options.catalogStore ?? options.dataGovernance?.catalog
    this.#dataGovernance = options.dataGovernance
    this.#engine = new AnalyticsQueryEngine({
      runtimeDataDir: options.runtimeDataDir,
      dataDir: options.dataDir ?? options.dataGovernance?.dataDir,
      catalogStore: this.#catalogStore,
      blobStore: options.blobStore ?? options.dataGovernance?.blobStore,
      dataGovernance: options.dataGovernance,
      readPort: options.readPort,
      protectedPaths: options.protectedPaths,
      maxConcurrentReads: options.maxConcurrentReads,
      mosaicTimeoutMs: options.mosaicTimeoutMs,
    })
  }

  getPoolStats() {
    return this.#engine.getPoolStats()
  }

  async listModels(actor: AnalyticsActorContext): Promise<readonly AnalyticalModelDescriptor[]> {
    assertAnalyticsRoleAllowed(actor)
    return this.#engine.listModels(actor)
  }

  async listDatasets(actor: AnalyticsActorContext): Promise<ListAnalyticsDatasetsResponse> {
    assertAnalyticsRoleAllowed(actor)
    const models = await this.#engine.listModels(actor)
    const datasets: AnalyticsDatasetDescriptor[] = []

    for (const model of models) {
      const catalogAsset = model.sourceKind === 'duckdb-lakehouse-cohort'
        ? this.#catalogStore?.getAsset(`lakehouse.${model.id}`)
        : undefined
      const effectiveNature = model.sourceKind === 'his-live-view'
        ? 'simulated'
        : inferEffectiveDataNature({
            classification: catalogAsset?.manifest.classification ?? model.classification,
            origin: catalogAsset?.manifest.origin,
            nature: catalogAsset?.manifest.nature,
          })

      datasets.push({
        datasetKey: model.id,
        sourceKind: 'semantic-model',
        title: model.title,
        description: model.description,
        modelId: model.id,
        nature: effectiveNature,
        classification: model.classification,
        rowCountEstimate: model.rowCount,
        format: model.sourceKind === 'his-live-view' ? 'live-his' : 'parquet',
        columns: model.columns.map(c => ({
          name: c.name,
          type: c.type,
          label: c.label,
        })),
      })
    }

    if (this.#catalogStore !== undefined) {
      const assets = this.#catalogStore.listAssets()
      for (const asset of assets) {
        const formatLower = asset.manifest.storage.format.toLowerCase()
        if (!profileableDatasetFormatSchema.safeParse(formatLower).success) {
          continue
        }
        const effectiveNature = inferEffectiveDataNature({
          classification: asset.manifest.classification,
          origin: asset.manifest.origin,
          nature: asset.manifest.nature,
        })
        const isSyntheticBench = asset.manifest.category === 'benchmark'
          && asset.manifest.lineage?.recipeId === 'synthetic-benchmark-v1'

        // Discover columns without spinning up DuckDB: cached profile -> contract fields -> benchmark defaults
        let columns: AnalyticsColumn[] = []
        let rowCountEstimate = parseBenchmarkRowCountFromSnapshotId(asset.manifest.lineage?.snapshotId)

        const cachedProfile = asset.manifest.storage.sha256 !== undefined
          ? this.#catalogStore.getDatasetProfile(asset.assetId, asset.version, asset.manifest.storage.sha256)
          : undefined
        if (cachedProfile !== undefined) {
          rowCountEstimate = cachedProfile.rowCount
          columns = cachedProfile.columns.map((c) => ({
            name: c.name,
            type: /^(?:TINYINT|SMALLINT|INTEGER|INT|BIGINT|HUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC)/i.test(c.duckdbType)
              ? 'number'
              : /^BOOL/i.test(c.duckdbType)
                ? 'boolean'
                : /^(?:DATE|TIMESTAMP)/i.test(c.duckdbType)
                  ? 'date'
                  : 'string',
          }))
        } else {
          const contracts = this.#catalogStore.listContracts({ assetId: asset.assetId })
          if (contracts.length > 0) {
            columns = contracts[0]!.contract.fields.map(f => ({
              name: f.name,
              type: mapContractFieldTypeToAnalyticsType(f.type),
            }))
          } else if (isSyntheticBench) {
            columns = [...this.#engine.getSyntheticBenchmarkColumns()]
          }
        }

        datasets.push({
          datasetKey: `${asset.assetId}@${asset.version}`,
          sourceKind: isSyntheticBench ? 'synthetic-benchmark' : 'catalog-asset',
          title: asset.manifest.title,
          description: asset.manifest.description ?? '',
          assetId: asset.assetId,
          version: asset.version,
          nature: effectiveNature,
          classification: asset.manifest.classification,
          ...(rowCountEstimate !== undefined ? { rowCountEstimate } : {}),
          format: formatLower,
          columns,
        })
      }
    }

    return listAnalyticsDatasetsResponseSchema.parse({
      datasets,
      models,
    })
  }

  async executeBatch(
    actor: AnalyticsActorContext,
    input: {
      readonly queries: readonly AnalyticalQueryDefinition[]
      readonly includeProfile?: boolean | undefined
    },
  ): Promise<AnalyticalBatchQueryResponse> {
    assertAnalyticsRoleAllowed(actor)
    try {
      return await this.#engine.executeBatch(actor, input.queries, input.includeProfile ?? false)
    } catch (error) {
      if (error instanceof SemanticCompileError) {
        throw new AnalyticsError(error.code, error.message, 400)
      }
      throw error
    }
  }

  async executePerspectiveVirtual(
    actor: AnalyticsActorContext,
    request: PerspectiveVirtualRequest,
    options?: { readonly wantBinaryArrow?: boolean },
  ): Promise<PerspectiveVirtualExecutionResult> {
    assertAnalyticsRoleAllowed(actor)
    return this.#engine.executePerspectiveVirtual(actor, request, options)
  }

  async executeMosaicQuery(
    actor: AnalyticsActorContext,
    request: MosaicQueryRequest,
    options?: { readonly wantBinaryArrow?: boolean },
  ): Promise<MosaicQueryExecutionResult> {
    assertAnalyticsRoleAllowed(actor)
    return this.#engine.executeMosaicQuery(actor, request, options)
  }

  async materializeSyntheticBenchmark(
    actor: AnalyticsActorContext,
    request: MaterializeSyntheticBenchmarkRequest,
  ): Promise<MaterializeSyntheticBenchmarkResponse> {
    assertAnalyticsAdminRole(actor)
    return this.#engine.materializeSyntheticBenchmark(request)
  }

  async ensureSpecialtyCohortsReady(options?: {
    readonly allowNetworkFetch?: boolean
    readonly forceRefresh?: boolean
  }): Promise<readonly AnalyticalModelDescriptor[]> {
    await this.#engine.ensureSpecialtyCohortsReady(options)
    return this.#engine.listModels({
      actorId: 'system:prepare',
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      roleCode: 'administrator',
    })
  }

  getAvailableModelIds(): ReadonlySet<string> {
    return this.#engine.getAvailableModelIds()
  }

  async searchDatasets(
    actor: AnalyticsActorContext,
    input: {
      readonly query?: string | undefined
      readonly category?: string | undefined
      readonly nature?: string | undefined
      readonly classification?: string | undefined
      readonly limit?: number | undefined
    },
  ): Promise<AnalyticsSearchDatasetsResult> {
    assertAnalyticsRoleAllowed(actor)
    const limit = Math.max(1, Math.min(100, input.limit ?? 30))
    const qLower = input.query?.trim().toLowerCase() ?? ''

    const parsedCategory = input.category !== undefined ? assetCategorySchema.safeParse(input.category) : undefined
    const parsedNature = input.nature !== undefined ? dataNatureSchema.safeParse(input.nature) : undefined
    const parsedClassification = input.classification !== undefined
      ? dataClassificationSchema.safeParse(input.classification)
      : undefined

    const rawAssets = this.#catalogStore?.listAssets({
      ...(parsedCategory?.success ? { category: parsedCategory.data } : {}),
      ...(parsedNature?.success ? { nature: parsedNature.data } : {}),
      ...(parsedClassification?.success ? { classification: parsedClassification.data } : {}),
      ...(qLower.length > 0 ? { query: qLower } : {}),
    }) ?? []

    const assets = rawAssets.slice(0, limit).map(asset => ({
      assetId: asset.assetId,
      version: asset.version,
      title: asset.manifest.title,
      ...(asset.manifest.description !== undefined ? { description: asset.manifest.description } : {}),
      category: asset.manifest.category,
      packKind: asset.manifest.packKind,
      classification: asset.manifest.classification,
      nature: inferEffectiveDataNature({
        classification: asset.manifest.classification,
        origin: asset.manifest.origin,
        nature: asset.manifest.nature,
      }),
      storageFormat: asset.manifest.storage.format,
    }))

    const listed = await this.listDatasets(actor)
    const filteredDatasets = listed.datasets.filter((d) => {
      if (parsedNature?.success && d.nature !== parsedNature.data) return false
      if (parsedClassification?.success && d.classification !== parsedClassification.data) return false
      if (qLower.length > 0) {
        const hay = `${d.datasetKey} ${d.title} ${d.description}`.toLowerCase()
        if (!hay.includes(qLower)) return false
      }
      return true
    }).slice(0, limit).map(d => ({
      datasetKey: d.datasetKey,
      sourceKind: d.sourceKind,
      title: d.title,
      nature: d.nature,
      classification: d.classification,
      ...(d.rowCountEstimate !== undefined ? { rowCountEstimate: d.rowCountEstimate } : {}),
      ...(d.format !== undefined ? { format: d.format } : {}),
      columnCount: d.columns.length,
    }))

    return { assets, datasets: filteredDatasets }
  }

  async inspectDataset(
    actor: AnalyticsActorContext,
    input: {
      readonly datasetKey?: string | undefined
      readonly assetId?: string | undefined
      readonly version?: string | undefined
      readonly modelId?: string | undefined
    },
  ): Promise<AnalyticsInspectDatasetResult> {
    assertAnalyticsRoleAllowed(actor)

    let resolvedModelId = input.modelId
    let resolvedAssetId = input.assetId
    let resolvedVersion = input.version

    if (resolvedModelId === undefined && resolvedAssetId === undefined && input.datasetKey !== undefined) {
      const key = input.datasetKey.trim()
      const parsedModel = analyticalModelIdSchema.safeParse(key)
      if (parsedModel.success) {
        resolvedModelId = parsedModel.data
      } else {
        const atIdx = key.lastIndexOf('@')
        if (atIdx > 0) {
          resolvedAssetId = key.slice(0, atIdx)
          resolvedVersion = key.slice(atIdx + 1)
        } else {
          resolvedAssetId = key
        }
      }
    }

    if (resolvedModelId !== undefined) {
      const parsedModel = analyticalModelIdSchema.safeParse(resolvedModelId)
      if (!parsedModel.success) {
        throw new AnalyticsError('DATASET_NOT_FOUND', `Unknown semantic model "${resolvedModelId}".`, 404)
      }
      const spec = SEMANTIC_MODEL_SPECS[parsedModel.data]
      const inspected = await this.#engine.inspectTargetSchema(actor, { modelId: parsedModel.data })
      return {
        kind: 'semantic-model',
        datasetKey: spec.id,
        title: spec.title,
        description: spec.description,
        nature: inspected.nature,
        classification: inspected.classification,
        license: spec.license,
        attribution: spec.attribution,
        storageFormat: spec.sourceKind === 'his-live-view' ? 'live-his' : 'parquet',
        columns: inspected.schema.map(c => ({
          name: c.name,
          type: c.type,
          ...(c.label !== undefined ? { label: c.label } : {}),
        })),
      }
    }

    if (resolvedAssetId === undefined) {
      throw new AnalyticsError('INVALID_REQUEST', 'Provide datasetKey, modelId, or assetId to inspect.', 400)
    }
    if (this.#catalogStore === undefined) {
      throw new AnalyticsError('CATALOG_UNAVAILABLE', 'DataCatalogStore is unavailable.', 503)
    }

    const asset = this.#catalogStore.getAsset(resolvedAssetId, resolvedVersion)
    if (asset === undefined) {
      throw new AnalyticsError(
        'DATASET_NOT_FOUND',
        `Catalog asset "${resolvedAssetId}"${resolvedVersion !== undefined ? `@${resolvedVersion}` : ''} was not found.`,
        404,
      )
    }

    const effectiveNature = inferEffectiveDataNature({
      classification: asset.manifest.classification,
      origin: asset.manifest.origin,
      nature: asset.manifest.nature,
    })

    let columns: readonly AnalyticsColumn[] = []
    try {
      const inspected = await this.#engine.inspectTargetSchema(actor, {
        assetId: asset.assetId,
        version: asset.version,
      })
      columns = inspected.schema
    } catch {
      const contracts = this.#catalogStore.listContracts({ assetId: asset.assetId })
      if (contracts.length > 0) {
        columns = contracts[0]!.contract.fields.map(f => ({
          name: f.name,
          type: mapContractFieldTypeToAnalyticsType(f.type),
        }))
      }
    }

    const upstream = this.#catalogStore.getUpstreamLineage(asset.assetId)
    const downstream = this.#catalogStore.getDownstreamLineage(asset.assetId)

    return {
      kind: 'catalog-asset',
      datasetKey: `${asset.assetId}@${asset.version}`,
      title: asset.manifest.title,
      ...(asset.manifest.description !== undefined ? { description: asset.manifest.description } : {}),
      nature: effectiveNature,
      classification: asset.manifest.classification,
      license: asset.manifest.license.id,
      ...(asset.manifest.license.attribution !== undefined ? { attribution: asset.manifest.license.attribution } : {}),
      storageFormat: asset.manifest.storage.format,
      ...(asset.manifest.usagePolicy !== undefined ? { usagePolicy: asset.manifest.usagePolicy } : {}),
      columns: columns.map(c => ({
        name: c.name,
        type: c.type,
        ...(c.label !== undefined ? { label: c.label } : {}),
      })),
      upstreamLineage: upstream.nodes.filter(n => n !== asset.assetId),
      downstreamLineage: downstream.nodes.filter(n => n !== asset.assetId),
    }
  }

  async profileAsset(
    actor: AnalyticsActorContext,
    input: {
      readonly assetId: string
      readonly version?: string | undefined
      readonly forceRefresh?: boolean | undefined
    },
  ): Promise<unknown> {
    assertAnalyticsRoleAllowed(actor)
    if (this.#dataGovernance === undefined) {
      throw new AnalyticsError('DATA_GOVERNANCE_UNAVAILABLE', 'DataGovernancePort is required to profile catalog assets.', 503)
    }
    const catalog = this.#catalogStore ?? this.#dataGovernance.catalog
    const asset = catalog.getAsset(input.assetId, input.version)
    if (asset === undefined) {
      throw new AnalyticsError(
        'DATASET_NOT_FOUND',
        `Catalog asset "${input.assetId}"${input.version !== undefined ? `@${input.version}` : ''} was not found.`,
        404,
      )
    }
    this.#engine.assertCatalogAssetPolicyAllowed(actor, asset)
    return this.#dataGovernance.profileAsset(input.assetId, {
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
    })
  }

  async close(): Promise<void> {
    await this.#engine.close()
  }
}
