import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type {
  AnalyticalBatchQueryResponse,
  AnalyticalModelDescriptor,
  AnalyticalQueryDefinition,
  AnalyticalQueryResult,
} from '@clinmesh/contracts/applications'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import {
  openClinicalLakehouseStore,
  withDuckDbConnection,
  type ClinicalLakehouseStore,
  type DuckDbParamValue,
} from '@clinmesh/data-foundation/lakehouse'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import {
  compileAnalyticalQueryToDuckDbSql,
  computeConsolidationKey,
  evaluateAnalyticalQueryInMemory,
  SEMANTIC_MODEL_SPECS,
  sortAnalyticalRows,
  type SemanticModelSpec,
} from '../domain/semantic-compiler.ts'
import type { ApplicationsActorContext, ApplicationsReadPort } from '../ports.ts'
import {
  ensureSpecialtyCohortsMaterialized,
  SPECIALTY_COHORT_TABLES,
  type SpecialtyCohortTableName,
} from './specialty-cohorts.ts'

const MAX_CACHE_ENTRIES = 256

interface CachedQueryValue {
  readonly result: AnalyticalQueryResult
  readonly cachedAtMs: number
}

function normalizeDuckDbValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') {
    const num = Number(value)
    return Number.isSafeInteger(num) ? num : value.toString()
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  return String(value)
}

function escapeSqlLiteralPath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replaceAll("'", "''")
}

/**
 * Single-process serialized DuckDB Node Neo + live HIS analytical query engine.
 * Features:
 * - Single-process promise queue serializing all DuckDB Node Neo operations (zero DuckLake write locks).
 * - Deterministic Semantic Compiler (zero arbitrary SQL strings).
 * - Query Consolidation (merges same model/dimensions/filters into ONE physical DuckDB scan).
 * - Snapshot-Aware Cache keyed by workspaceId + epoch + snapshotId + roleScope + canonicalQueryHash.
 * - Clinical-role read-only access with strict Case Truth isolation.
 */
/** Process-wide serialized queue ensuring single-writer/single-connection DuckDB Node Neo safety across engine instances. */
let processDuckDbQueue: Promise<unknown> = Promise.resolve()

export class AnalyticalQueryEngine {
  readonly #lakeRootDir: string
  readonly #blobRootDir: string
  readonly #sourcesCacheDir: string
  readonly #catalogStore: DataCatalogStore | undefined
  readonly #readPort: ApplicationsReadPort
  readonly #cache = new Map<string, CachedQueryValue>()
  readonly #snapshotSourceModes = new Map<string, 'downloaded-open-dataset' | 'calibrated-synthetic' | 'cached-snapshot'>()
  #store: ClinicalLakehouseStore | null = null
  #cohortsReadyPromise: Promise<void> | null = null

  constructor(options: {
    readonly runtimeDataDir: string
    readonly catalogStore?: DataCatalogStore | undefined
    readonly readPort: ApplicationsReadPort
  }) {
    this.#lakeRootDir = join(options.runtimeDataDir, 'lake')
    this.#blobRootDir = join(options.runtimeDataDir, 'blobs')
    this.#sourcesCacheDir = join(options.runtimeDataDir, 'specialty-sources')
    this.#catalogStore = options.catalogStore
    this.#readPort = options.readPort
  }

  #enqueueDuckDb<T>(task: () => Promise<T>): Promise<T> {
    const run = processDuckDbQueue.then(task, task)
    processDuckDbQueue = run.then(() => undefined, () => undefined)
    return run
  }

  #ensureStore(): ClinicalLakehouseStore {
    if (this.#store === null) {
      this.#store = openClinicalLakehouseStore({
        lakeRootDir: this.#lakeRootDir,
        blobStore: new LocalFsBlobStore(this.#blobRootDir),
        ...(this.#catalogStore ? { dataCatalog: this.#catalogStore } : {}),
      })
    }
    return this.#store
  }

  async ensureSpecialtyCohortsReady(options?: {
    readonly allowNetworkFetch?: boolean
    readonly forceRefresh?: boolean
    readonly fetchImpl?: typeof fetch
  }): Promise<void> {
    if (!options?.forceRefresh && !options?.allowNetworkFetch && this.#cohortsReadyPromise !== null) {
      return this.#cohortsReadyPromise
    }
    const work = this.#enqueueDuckDb(async () => {
      const store = this.#ensureStore()
      const materialized = await ensureSpecialtyCohortsMaterialized(store, {
        sourcesCacheDir: this.#sourcesCacheDir,
        ...(options?.allowNetworkFetch !== undefined ? { allowNetworkFetch: options.allowNetworkFetch } : {}),
        ...(options?.forceRefresh !== undefined ? { forceRefresh: options.forceRefresh } : {}),
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      })
      for (const item of materialized) {
        this.#snapshotSourceModes.set(item.tableName, item.sourceMode)
      }
    })
    if (!options?.forceRefresh && !options?.allowNetworkFetch) {
      this.#cohortsReadyPromise = work
    }
    try {
      await work
    } catch (error) {
      if (this.#cohortsReadyPromise === work) {
        this.#cohortsReadyPromise = null
      }
      throw error
    }
  }

  async listModels(actor: ApplicationsActorContext): Promise<AnalyticalModelDescriptor[]> {
    await this.ensureSpecialtyCohortsReady()
    const store = this.#ensureStore()
    const descriptors: AnalyticalModelDescriptor[] = []

    for (const spec of Object.values(SEMANTIC_MODEL_SPECS)) {
      if (spec.sourceKind === 'his-live-view') {
        const rows = this.#readPort.readHisModelRows(
          { workspaceId: actor.workspaceId, epoch: actor.epoch },
          spec.id as 'his_encounters' | 'his_observations' | 'his_diagnoses' | 'his_medications',
        )
        descriptors.push({
          id: spec.id,
          title: spec.title,
          description: spec.description,
          sourceKind: spec.sourceKind,
          grain: spec.grain,
          classification: spec.classification,
          license: spec.license,
          attribution: spec.attribution,
          available: true,
          rowCount: rows.length,
          snapshotId: `${actor.workspaceId}:${actor.epoch}:live`,
          columns: [...spec.columns],
        })
      } else {
        const snap = store.getSnapshot(spec.tableName)
        descriptors.push({
          id: spec.id,
          title: spec.title,
          description: spec.description,
          sourceKind: spec.sourceKind,
          grain: spec.grain,
          classification: spec.classification,
          license: spec.license,
          attribution: spec.attribution,
          available: snap !== undefined,
          rowCount: snap?.rowCount ?? 0,
          snapshotId: snap ? `${snap.tableName}@v${snap.snapshotVersion}:${snap.parquetSha256.slice(0, 12)}` : 'unmaterialized',
          columns: [...spec.columns],
        })
      }
    }
    return descriptors
  }

  #buildCacheKey(
    actor: ApplicationsActorContext,
    snapshotId: string,
    canonicalQueryKey: string,
    includeProfile: boolean,
  ): string {
    const hash = createHash('sha256')
      .update(JSON.stringify({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        roleCode: actor.roleCode,
        snapshotId,
        canonicalQueryKey,
        includeProfile,
      }))
      .digest('hex')
      .slice(0, 24)
    return `snap:${snapshotId}:r:${actor.roleCode}:q:${hash}`
  }

  #putCache(key: string, result: AnalyticalQueryResult): void {
    if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.#cache.keys().next().value
      if (oldestKey !== undefined) this.#cache.delete(oldestKey)
    }
    this.#cache.set(key, { result, cachedAtMs: Date.now() })
  }

  async executeBatch(
    actor: ApplicationsActorContext,
    queries: readonly AnalyticalQueryDefinition[],
    includeProfile = false,
  ): Promise<AnalyticalBatchQueryResponse> {
    const batchStarted = performance.now()
    const needsDuckDb = queries.some(q => SEMANTIC_MODEL_SPECS[q.model].sourceKind === 'duckdb-lakehouse-cohort')
    if (needsDuckDb) {
      await this.ensureSpecialtyCohortsReady()
    }

    const results: Record<string, AnalyticalQueryResult> = {}
    let physicalScans = 0
    let cacheHits = 0

    // Separate cached hits vs uncached misses
    interface PendingQuery {
      readonly query: AnalyticalQueryDefinition
      readonly spec: SemanticModelSpec
      readonly snapshotId: string
      readonly cacheKey: string
      readonly canonicalKey: string
    }
    const misses: PendingQuery[] = []

    for (const query of queries) {
      const spec = SEMANTIC_MODEL_SPECS[query.model]
      const compiled = compileAnalyticalQueryToDuckDbSql(query)
      const snapshotId = this.#resolveSnapshotId(actor, spec)
      const cacheKey = this.#buildCacheKey(actor, snapshotId, compiled.canonicalKey, includeProfile)
      const cached = this.#cache.get(cacheKey)
      if (cached) {
        cacheHits += 1
        results[query.id] = {
          ...cached.result,
          queryId: query.id,
          profile: {
            ...cached.result.profile,
            cacheHit: true,
          },
        }
      } else {
        misses.push({
          query,
          spec,
          snapshotId,
          cacheKey,
          canonicalKey: compiled.canonicalKey,
        })
      }
    }

    // Group misses for Query Consolidation (same model + dimensions + filters -> single scan)
    const consolidationGroups = new Map<string, PendingQuery[]>()
    const standalone: PendingQuery[] = []
    for (const item of misses) {
      const key = item.spec.sourceKind === 'duckdb-lakehouse-cohort'
        ? computeConsolidationKey(item.query)
        : null
      if (key === null) {
        standalone.push(item)
      } else {
        const list = consolidationGroups.get(key)
        if (list) list.push(item)
        else consolidationGroups.set(key, [item])
      }
    }

    // Execute standalone queries (live HIS views or raw detail selects)
    for (const item of standalone) {
      physicalScans += 1
      const res = item.spec.sourceKind === 'his-live-view'
        ? this.#executeHisLiveQuery(actor, item.query, item.spec, item.snapshotId, item.cacheKey, includeProfile)
        : await this.#executeDuckDbGroup(actor, [item], includeProfile)
      const single = Array.isArray(res) ? res[0]! : res
      results[item.query.id] = single
      this.#putCache(item.cacheKey, single)
    }

    // Execute consolidated DuckDB groups (1 physical scan per group!)
    for (const group of consolidationGroups.values()) {
      physicalScans += 1
      const groupResults = await this.#executeDuckDbGroup(actor, group, includeProfile)
      for (let i = 0; i < group.length; i += 1) {
        const item = group[i]!
        const res = groupResults[i]!
        results[item.query.id] = res
        this.#putCache(item.cacheKey, res)
      }
    }

    return {
      results,
      totalDurationMs: Number((performance.now() - batchStarted).toFixed(2)),
      physicalScans,
      requestedQueries: queries.length,
      cacheHits,
    }
  }

  #resolveLineageMetadata(spec: SemanticModelSpec): {
    readonly classification: 'synthetic' | 'public-deidentified'
    readonly license: string
    readonly attribution: string
  } {
    if (spec.sourceKind === 'his-live-view') {
      return {
        classification: spec.classification,
        license: spec.license,
        attribution: spec.attribution,
      }
    }
    const mode = this.#snapshotSourceModes.get(spec.tableName)
    const catalogAsset = this.#catalogStore?.getAsset(`lakehouse.${spec.tableName}`)
    const nature = catalogAsset?.manifest.nature

    // Pima-backed mixed demo cohort: preserve upstream NIDDK attribution while marking synthetic demo covariates honestly.
    if (nature === 'mixed' && mode !== 'calibrated-synthetic') {
      return {
        classification: 'synthetic',
        license: spec.license,
        attribution: spec.attribution,
      }
    }

    const isOfflineSynthetic = mode === 'calibrated-synthetic'
      || nature === 'simulated'
      || (nature === undefined && catalogAsset?.manifest.classification === 'synthetic')
    if (isOfflineSynthetic) {
      return {
        classification: 'synthetic',
        license: 'CC0-1.0 / ClinMesh Calibrated Offline Synthetic Cohort',
        attribution: `${spec.title}（离线合成校准回退队列，未联网拉取外部源件；Zone 2 DuckLake Parquet）`,
      }
    }
    return {
      classification: spec.classification,
      license: spec.license,
      attribution: spec.attribution,
    }
  }

  #resolveSnapshotId(actor: ApplicationsActorContext, spec: SemanticModelSpec): string {
    if (spec.sourceKind === 'his-live-view') {
      const rows = this.#readPort.readHisModelRows(
        { workspaceId: actor.workspaceId, epoch: actor.epoch },
        spec.id as 'his_encounters' | 'his_observations' | 'his_diagnoses' | 'his_medications',
      )
      const contentHash = createHash('sha256')
        .update(JSON.stringify(rows))
        .digest('hex')
        .slice(0, 12)
      return `${actor.workspaceId}:${actor.epoch}:n${rows.length}:${contentHash}`
    }
    const snap = this.#ensureStore().getSnapshot(spec.tableName)
    return snap ? `${snap.tableName}@v${snap.snapshotVersion}:${snap.parquetSha256.slice(0, 12)}` : 'empty'
  }

  #executeHisLiveQuery(
    actor: ApplicationsActorContext,
    query: AnalyticalQueryDefinition,
    spec: SemanticModelSpec,
    snapshotId: string,
    cacheKey: string,
    includeProfile: boolean,
  ): AnalyticalQueryResult {
    const started = performance.now()
    const compiled = compileAnalyticalQueryToDuckDbSql(query)
    const rawRows = this.#readPort.readHisModelRows(
      { workspaceId: actor.workspaceId, epoch: actor.epoch },
      spec.id as 'his_encounters' | 'his_observations' | 'his_diagnoses' | 'his_medications',
    )
    const evaluated = evaluateAnalyticalQueryInMemory(query, rawRows)
    const durationMs = Number((performance.now() - started).toFixed(2))
    return {
      queryId: query.id,
      columns: [...evaluated.columns],
      rows: [...evaluated.rows],
      lineage: {
        model: spec.id,
        sourceKind: spec.sourceKind,
        tableName: spec.tableName,
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        snapshotId,
        classification: spec.classification,
        license: spec.license,
        attribution: spec.attribution,
        executedAt: new Date().toISOString(),
      },
      profile: {
        durationMs,
        cacheHit: false,
        cacheKey,
        consolidatedGroupSize: 1,
        sampleSizeN: evaluated.sampleSizeN,
        returnedRowCount: evaluated.rows.length,
        missingCounts: evaluated.missingCounts,
        compiledSqlPreview: compiled.sql,
        ...(includeProfile ? { explainPlan: `LIVE_HIS_IN_MEMORY_SCAN(${spec.tableName}, rows=${rawRows.length})` } : {}),
      },
    }
  }

  async #executeDuckDbGroup(
    actor: ApplicationsActorContext,
    group: readonly {
      readonly query: AnalyticalQueryDefinition
      readonly spec: SemanticModelSpec
      readonly snapshotId: string
      readonly cacheKey: string
    }[],
    includeProfile: boolean,
  ): Promise<AnalyticalQueryResult[]> {
    const first = group[0]!
    const spec = first.spec
    const store = this.#ensureStore()
    const snapshot = store.getSnapshot(spec.tableName)
    if (!snapshot) {
      throw new Error(`DuckLake specialty cohort snapshot "${spec.tableName}" is unavailable`)
    }
    const parquetPath = await store.resolveVerifiedParquetPath(snapshot)

    return this.#enqueueDuckDb(async () => {
      const started = performance.now()
      return withDuckDbConnection(async (connection) => {
        const escapedPath = escapeSqlLiteralPath(parquetPath)
        await connection.run(`CREATE TEMP TABLE __cm_source AS SELECT * FROM read_parquet('${escapedPath}')`)
        // Hard DuckDB lockdown after loading verified single Parquet snapshot
        await connection.run('SET enable_external_access = false')
        await connection.run('SET lock_configuration = true')

        // Compute sample size & missingness profile once for the group
        const firstCompiled = compileAnalyticalQueryToDuckDbSql(first.query)
        const countReader = await connection.runAndReadAll('SELECT COUNT(*) AS n FROM __cm_source')
        const totalN = Number(countReader.getRowObjectsJson()[0]?.n ?? 0)

        const missingCounts: Record<string, number> = {}
        const nullExprs = spec.columns
          .map(c => `SUM(CASE WHEN "${c.name}" IS NULL THEN 1 ELSE 0 END) AS "${c.name}"`)
          .join(', ')
        const nullReader = await connection.runAndReadAll(`SELECT ${nullExprs} FROM __cm_source`)
        const nullRow = nullReader.getRowObjectsJson()[0] ?? {}
        for (const col of spec.columns) {
          const cnt = Number(nullRow[col.name] ?? 0)
          if (cnt > 0) missingCounts[col.name] = cnt
        }

        // Consolidation: if multiple queries share (model, dimensions, filters), combine measures into 1 physical scan
        if (group.length > 1) {
          const measureAliases = new Map<string, { alias: string; measure: AnalyticalQueryDefinition['measures'][number] }>()
          const mergedMeasures: AnalyticalQueryDefinition['measures'][number][] = []
          const queryMeasureMap: Array<Map<string, string>> = []

          for (const item of group) {
            const localMap = new Map<string, string>()
            for (const m of item.query.measures) {
              const sig = JSON.stringify({ ...m, id: '' })
              const existing = measureAliases.get(sig)
              if (existing) {
                localMap.set(m.id, existing.alias)
              } else {
                const alias = `m_${mergedMeasures.length}`
                const renamed = { ...m, id: alias }
                measureAliases.set(sig, { alias, measure: renamed })
                mergedMeasures.push(renamed)
                localMap.set(m.id, alias)
              }
            }
            queryMeasureMap.push(localMap)
          }

          const mergedQuery: AnalyticalQueryDefinition = {
            id: 'consolidated_scan',
            title: 'Consolidated Scan',
            model: first.query.model,
            dimensions: first.query.dimensions,
            measures: mergedMeasures,
            filters: first.query.filters,
            orderBy: [],
            // Avoid premature top-K truncation before per-query orderBy; grouped scans use full bucket budget (500)
            limit: 500,
          }
          const mergedCompiled = compileAnalyticalQueryToDuckDbSql(mergedQuery)
          const reader = await connection.runAndReadAll(
            mergedCompiled.sql,
            mergedCompiled.params as DuckDbParamValue[],
          )
          const scannedRows = reader.getRowObjectsJson().map((raw) => {
            const normalized: Record<string, string | number | boolean | null> = {}
            for (const [k, v] of Object.entries(raw)) normalized[k] = normalizeDuckDbValue(v)
            return normalized
          })

          let explainPlan: string | undefined
          if (includeProfile) {
            const expReader = await connection.runAndReadAll(
              `EXPLAIN ${mergedCompiled.sql}`,
              mergedCompiled.params as DuckDbParamValue[],
            )
            explainPlan = expReader.getRowObjectsJson()
              .map(r => Object.values(r).map(v => String(v ?? '')).join(' '))
              .join('\n')
              .slice(0, 2_000)
          }
          const durationMs = Number((performance.now() - started).toFixed(2))
          const executedAt = new Date().toISOString()
          const lineageMeta = this.#resolveLineageMetadata(spec)

          return group.map((item, idx) => {
            const localMap = queryMeasureMap[idx]!
            const compiled = compileAnalyticalQueryToDuckDbSql(item.query)
            const projected = scannedRows.map((row) => {
              const out: Record<string, string | number | boolean | null> = {}
              for (const dim of item.query.dimensions) out[dim] = row[dim] ?? null
              for (const m of item.query.measures) {
                const alias = localMap.get(m.id)!
                out[m.id] = row[alias] ?? null
              }
              return out
            })
            sortAnalyticalRows(projected, item.query.orderBy)
            const sliced = projected.slice(0, item.query.limit)
            return {
              queryId: item.query.id,
              columns: [...compiled.outputColumns],
              rows: sliced,
              lineage: {
                model: spec.id,
                sourceKind: spec.sourceKind,
                tableName: spec.tableName,
                workspaceId: actor.workspaceId,
                epoch: actor.epoch,
                snapshotId: item.snapshotId,
                classification: lineageMeta.classification,
                license: lineageMeta.license,
                attribution: lineageMeta.attribution,
                executedAt,
              },
              profile: {
                durationMs,
                cacheHit: false,
                cacheKey: item.cacheKey,
                consolidatedGroupSize: group.length,
                sampleSizeN: totalN,
                returnedRowCount: sliced.length,
                missingCounts,
                compiledSqlPreview: mergedCompiled.sql,
                ...(explainPlan ? { explainPlan } : {}),
              },
            }
          })
        }

        // Single DuckDB query path
        const reader = await connection.runAndReadAll(
          firstCompiled.sql,
          firstCompiled.params as DuckDbParamValue[],
        )
        const rows = reader.getRowObjectsJson().map((raw) => {
          const normalized: Record<string, string | number | boolean | null> = {}
          for (const [k, v] of Object.entries(raw)) normalized[k] = normalizeDuckDbValue(v)
          return normalized
        })
        let explainPlan: string | undefined
        if (includeProfile) {
          const expReader = await connection.runAndReadAll(
            `EXPLAIN ${firstCompiled.sql}`,
            firstCompiled.params as DuckDbParamValue[],
          )
          explainPlan = expReader.getRowObjectsJson()
            .map(r => Object.values(r).map(v => String(v ?? '')).join(' '))
            .join('\n')
            .slice(0, 2_000)
        }
        const durationMs = Number((performance.now() - started).toFixed(2))
        const lineageMeta = this.#resolveLineageMetadata(spec)
        return [{
          queryId: first.query.id,
          columns: [...firstCompiled.outputColumns],
          rows,
          lineage: {
            model: spec.id,
            sourceKind: spec.sourceKind,
            tableName: spec.tableName,
            workspaceId: actor.workspaceId,
            epoch: actor.epoch,
            snapshotId: first.snapshotId,
            classification: lineageMeta.classification,
            license: lineageMeta.license,
            attribution: lineageMeta.attribution,
            executedAt: new Date().toISOString(),
          },
          profile: {
            durationMs,
            cacheHit: false,
            cacheKey: first.cacheKey,
            consolidatedGroupSize: 1,
            sampleSizeN: totalN,
            returnedRowCount: rows.length,
            missingCounts,
            compiledSqlPreview: firstCompiled.sql,
            ...(explainPlan ? { explainPlan } : {}),
          },
        }]
      })
    })
  }

  getAvailableModelIds(): ReadonlySet<string> {
    const ids = new Set<string>(['his_encounters', 'his_observations', 'his_diagnoses', 'his_medications'])
    if (this.#store) {
      for (const table of SPECIALTY_COHORT_TABLES) {
        if (this.#store.getSnapshot(table as SpecialtyCohortTableName)) {
          ids.add(table)
        }
      }
    } else {
      for (const table of SPECIALTY_COHORT_TABLES) ids.add(table)
    }
    return ids
  }

  async close(): Promise<void> {
    await processDuckDbQueue
    this.#store?.close()
    this.#store = null
    this.#cache.clear()
  }
}
