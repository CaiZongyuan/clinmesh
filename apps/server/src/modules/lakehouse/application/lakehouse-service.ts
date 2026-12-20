import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { RemoteVisibilityViolationError } from '@clinmesh/data-foundation/distribution'
import {
  FhirPipelineError,
  buildDatasetPackageFromLakehouse,
  buildGoldenCasePackFromSilver,
  ingestFhirBundleToBronze,
  loadCanonicalViewDefinitions,
  promoteBronzeToSilver,
} from '@clinmesh/data-foundation/fhir-pipeline'
import {
  ClinicalLakehouseStore,
  LakehouseError,
  type LakehouseQueryResult,
  type LakehouseSnapshotRecord,
  type LakehouseStatus,
  type LakehouseTableSummary,
} from '@clinmesh/data-foundation/lakehouse'
import { z } from 'zod'
import {
  DataGovernanceError,
  type DataGovernancePort,
  type RemoteDistributionPort,
} from '../../data-governance/ports.ts'
import {
  LakehouseModuleError,
  lakehouseFhirToGoldenCaseRequestSchema,
  lakehouseQueryBodySchema,
  lakehouseTableNameParamSchema,
  type LakehouseFhirToGoldenCaseRequest,
  type LakehouseQueryBody,
} from '../domain/schemas.ts'
import type {
  FhirToGoldenCasePipelineResponse,
  LakehousePort,
} from '../ports.ts'

export interface LakehouseServiceOptions {
  readonly dataGovernance: DataGovernancePort
  readonly remoteDistribution?: RemoteDistributionPort | undefined
  readonly lakeRootDir?: string
  readonly catalogDatabasePath?: string
  readonly viewDefinitionsDir?: string
}

function mapLakehouseError(error: unknown): LakehouseModuleError | undefined {
  if (error instanceof LakehouseModuleError) return error
  if (error instanceof DataGovernanceError) {
    return new LakehouseModuleError(error.code, error.message, error.status, error.details)
  }
  if (error instanceof RemoteVisibilityViolationError) {
    return new LakehouseModuleError(error.code, error.message, 403, {
      assetId: error.assetId,
      remoteId: error.remoteId,
      reasons: [...error.reasons],
    })
  }
  if (error instanceof z.ZodError) {
    return new LakehouseModuleError(
      'INVALID_INPUT',
      error.issues[0]?.message ?? 'Lakehouse request input failed validation',
      400,
    )
  }
  if (error instanceof FhirPipelineError) {
    const status = error.code === 'BRONZE_ASSET_NOT_FOUND'
      || error.code === 'SILVER_ASSET_NOT_FOUND'
      || error.code === 'LAKEHOUSE_TABLE_MISSING'
      || error.code === 'PATIENT_NOT_FOUND'
      ? 404
      : error.code === 'DEIDENTIFICATION_ATTESTATION_REQUIRED' || error.code === 'PHI_FIELD_VIOLATION'
        ? 400
        : 409
    return new LakehouseModuleError(error.code, error.message, status, error.details)
  }
  if (error instanceof LakehouseError) {
    const status = error.code === 'LAKEHOUSE_SNAPSHOT_NOT_FOUND'
      ? 404
      : error.code === 'INVALID_LAKEHOUSE_QUERY' || error.code === 'INVALID_LAKEHOUSE_SCHEMA'
        ? 400
        : error.code === 'LAKEHOUSE_CLOSED'
          ? 503
          : 409
    return new LakehouseModuleError(error.code, error.message, status)
  }
  if (error instanceof Error) {
    if (error.message.startsWith('LAKEHOUSE_SNAPSHOT_NOT_FOUND:')) {
      return new LakehouseModuleError('LAKEHOUSE_SNAPSHOT_NOT_FOUND', error.message, 404)
    }
    if (error.message.startsWith('INVALID_LAKEHOUSE_QUERY:') || error.message.startsWith('INVALID_LAKEHOUSE_SCHEMA:')) {
      return new LakehouseModuleError('INVALID_LAKEHOUSE_QUERY', error.message, 400)
    }
    if (error.message.startsWith('LAKEHOUSE_SNAPSHOT_TAMPERED:')) {
      return new LakehouseModuleError('LAKEHOUSE_SNAPSHOT_TAMPERED', error.message, 409)
    }
    if (error.message.startsWith('LAKEHOUSE_CLOSED:')) {
      return new LakehouseModuleError('LAKEHOUSE_CLOSED', error.message, 503)
    }
  }
  return undefined
}

function rethrowMapped(error: unknown): never {
  const mapped = mapLakehouseError(error)
  if (mapped !== undefined) throw mapped
  throw error
}

export class LakehouseService implements LakehousePort {
  readonly #dataGovernance: DataGovernancePort
  #remoteDistribution: RemoteDistributionPort | undefined
  readonly #store: ClinicalLakehouseStore
  readonly #viewDefinitionsDir: string
  readonly #inFlightCoordinates = new Set<string>()

  constructor(options: LakehouseServiceOptions) {
    this.#dataGovernance = options.dataGovernance
    this.#remoteDistribution = options.remoteDistribution
    const lakeRootDir = resolve(options.lakeRootDir ?? join(options.dataGovernance.runtimeDataDir, 'lake'))
    this.#viewDefinitionsDir = resolve(
      options.viewDefinitionsDir ?? join(options.dataGovernance.dataDir, 'view-definitions'),
    )
    this.#store = new ClinicalLakehouseStore({
      lakeRootDir,
      ...(options.catalogDatabasePath === undefined ? {} : { catalogDatabasePath: options.catalogDatabasePath }),
      blobStore: options.dataGovernance.blobStore,
      dataCatalog: options.dataGovernance.catalog,
    })
  }

  attachRemoteDistribution(remoteDistribution: RemoteDistributionPort | undefined): void {
    this.#remoteDistribution = remoteDistribution
  }

  get store(): ClinicalLakehouseStore {
    return this.#store
  }

  async getStatus(): Promise<LakehouseStatus> {
    try {
      return await this.#store.status()
    } catch (error) {
      rethrowMapped(error)
    }
  }

  listTables(): LakehouseTableSummary[] {
    try {
      return this.#store.listTables()
    } catch (error) {
      rethrowMapped(error)
    }
  }

  listSnapshots(tableName: string): LakehouseSnapshotRecord[] {
    try {
      const safeName = lakehouseTableNameParamSchema.parse(tableName)
      return this.#store.listSnapshots(safeName)
    } catch (error) {
      rethrowMapped(error)
    }
  }

  async queryTable(tableName: string, query?: LakehouseQueryBody): Promise<LakehouseQueryResult> {
    try {
      const safeName = lakehouseTableNameParamSchema.parse(tableName)
      const parsed = query === undefined ? {} : lakehouseQueryBodySchema.parse(query)
      return await this.#store.queryTable(safeName, {
        ...(parsed.version === undefined ? {} : { version: parsed.version }),
        ...(parsed.columns === undefined ? {} : { columns: parsed.columns }),
        ...(parsed.whereSql === undefined ? {} : { whereSql: parsed.whereSql }),
        ...(parsed.orderBy === undefined ? {} : { orderBy: parsed.orderBy }),
        ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
        ...(parsed.offset === undefined ? {} : { offset: parsed.offset }),
      })
    } catch (error) {
      rethrowMapped(error)
    }
  }

  async #collectReferencedBlobKeys(): Promise<Set<string>> {
    const referenced = new Set<string>()
    for (const record of this.#dataGovernance.catalog.listAssets()) {
      const uri = record.manifest.storage.uri
      if (uri.startsWith('blob://')) {
        referenced.add(uri.slice('blob://'.length).replace(/^\/+/, ''))
      }
    }
    for (const table of this.#store.listTables()) {
      for (const snap of this.#store.listSnapshots(table.tableName)) {
        referenced.add(snap.parquetBlobKey)
      }
    }
    const installedPacks = await this.#dataGovernance.packManager.listInstalledPacks()
    for (const pack of installedPacks) {
      for (const ref of pack.manifest.mediaRefs) {
        referenced.add(`sha256/${ref.sha256.slice(0, 2)}/${ref.sha256}`)
      }
    }
    return referenced
  }

  async #rollbackFailedPipeline(state: {
    readonly bronzeAssetId: string
    readonly silverAssetId: string
    readonly datasetVersion: string
    readonly createdBronze: boolean
    readonly createdSilver: boolean
    readonly createdCasePack?: { readonly packId: string; readonly version: string }
    readonly createdDatasetPack?: { readonly packId: string; readonly version: string }
    readonly tableVersionsBefore: ReadonlyMap<string, number>
    readonly candidateBlobKeys: ReadonlySet<string>
  }): Promise<void> {
    const catalog = this.#dataGovernance.catalog
    const blobKeysToCheck = new Set<string>(state.candidateBlobKeys)

    if (state.createdDatasetPack !== undefined) {
      await this.#dataGovernance.packManager
        .uninstallPack(state.createdDatasetPack.packId, state.createdDatasetPack.version)
        .catch(() => undefined)
    }

    if (state.createdCasePack !== undefined) {
      await this.#dataGovernance.packManager
        .uninstallPack(state.createdCasePack.packId, state.createdCasePack.version)
        .catch(() => undefined)
    }

    // Delete ONLY lakehouse snapshots written by this failed Silver version (never touch concurrent runs for other versions of the same datasetId).
    for (const table of this.#store.listTables()) {
      const beforeVersion = state.tableVersionsBefore.get(table.tableName) ?? 0
      const tableSnapshots = this.#store
        .listSnapshots(table.tableName)
        .filter(
          snap =>
            snap.snapshotVersion > beforeVersion
            && snap.sourceAssetId === state.silverAssetId
            && snap.sourceAssetVersion === state.datasetVersion,
        )
        .toSorted((left, right) => right.snapshotVersion - left.snapshotVersion)

      for (const snap of tableSnapshots) {
        blobKeysToCheck.add(snap.parquetBlobKey)
        await this.#store.deleteSnapshot(table.tableName, snap.snapshotVersion).catch(() => undefined)
      }
    }

    // Remove Silver validation runs, lineage, asset row, and orphaned contracts.
    try {
      catalog.deleteValidationRuns(state.silverAssetId, state.datasetVersion)
      catalog.deleteLineageForChild(state.silverAssetId, state.datasetVersion)
      if (state.createdSilver) {
        catalog.deleteAsset(state.silverAssetId, state.datasetVersion)
      }
      const hasOtherInFlightSilver = [...this.#inFlightCoordinates].some(
        key => key.startsWith(`${state.silverAssetId}@`) && key !== `${state.silverAssetId}@${state.datasetVersion}`,
      )
      if (catalog.listAssets({ assetId: state.silverAssetId }).length === 0 && !hasOtherInFlightSilver) {
        catalog.deleteContractsForAsset(state.silverAssetId)
      }
    } catch {
      // Best-effort compensation: never mask the original pipeline failure.
    }

    // Remove Bronze asset & child lineage if created during this failed run.
    if (state.createdBronze) {
      try {
        catalog.deleteLineageForChild(state.bronzeAssetId, state.datasetVersion)
        catalog.deleteAsset(state.bronzeAssetId, state.datasetVersion)
      } catch {
        // Best-effort compensation.
      }
    }

    // Remove any newly written blobs that are not referenced by any surviving asset, snapshot, or pack.
    if (blobKeysToCheck.size > 0) {
      try {
        const stillReferenced = await this.#collectReferencedBlobKeys()
        for (const blobKey of blobKeysToCheck) {
          if (!stillReferenced.has(blobKey)) {
            await this.#dataGovernance.blobStore.delete(blobKey).catch(() => undefined)
          }
        }
      } catch {
        // Best-effort compensation.
      }
    }
  }

  async runFhirToGoldenCasePipeline(
    rawInput: LakehouseFhirToGoldenCaseRequest,
  ): Promise<FhirToGoldenCasePipelineResponse> {
    const input = lakehouseFhirToGoldenCaseRequestSchema.parse(rawInput)
    const bronzeAssetId = `${input.datasetId}.bronze`
    const silverAssetId = `${input.datasetId}.silver`
    const datasetPackId = input.buildDatasetPackage
      ? (input.datasetPackageId ?? `${input.packId}-dataset`)
      : undefined

    const requiredCoords: Array<{ readonly key: string; readonly label: string }> = [
      { key: `${bronzeAssetId}@${input.version}`, label: `${bronzeAssetId}@${input.version}` },
      { key: `${silverAssetId}@${input.version}`, label: `${silverAssetId}@${input.version}` },
      { key: `${input.packId}@${input.packVersion}`, label: `${input.packId}@${input.packVersion}` },
      ...(datasetPackId === undefined
        ? []
        : [{ key: `${datasetPackId}@${input.packVersion}`, label: `${datasetPackId}@${input.packVersion}` }]),
    ]

    // Reject self-colliding output coordinates (e.g. datasetPackageId === packId, or packId colliding with Bronze/Silver assetId at the same version) BEFORE any write.
    const seenOutputKeys = new Set<string>()
    const selfCollisions: string[] = []
    for (const coord of requiredCoords) {
      if (seenOutputKeys.has(coord.key)) {
        selfCollisions.push(coord.label)
      }
      seenOutputKeys.add(coord.key)
    }
    if (selfCollisions.length > 0) {
      throw new LakehouseModuleError(
        'IMMUTABLE_VERSION_CONFLICT',
        `Pipeline output coordinates collide with each other: ${selfCollisions.join(', ')}`,
        409,
        { conflicts: selfCollisions },
      )
    }

    // Reject reuse of immutable dataset/pack version coordinates BEFORE any durable write.
    const conflicts: string[] = []
    for (const coord of requiredCoords) {
      if (this.#inFlightCoordinates.has(coord.key)) {
        conflicts.push(`${coord.label} (in-flight)`)
      }
    }
    if (this.#dataGovernance.catalog.getAsset(bronzeAssetId, input.version) !== undefined) {
      conflicts.push(`${bronzeAssetId}@${input.version}`)
    }
    if (this.#dataGovernance.catalog.getAsset(silverAssetId, input.version) !== undefined) {
      conflicts.push(`${silverAssetId}@${input.version}`)
    }
    if (
      this.#dataGovernance.catalog.getAsset(input.packId, input.packVersion) !== undefined
      || (await this.#dataGovernance.packManager.inspectPack(input.packId, input.packVersion)) !== undefined
    ) {
      conflicts.push(`${input.packId}@${input.packVersion}`)
    }
    if (
      datasetPackId !== undefined
      && (this.#dataGovernance.catalog.getAsset(datasetPackId, input.packVersion) !== undefined
        || (await this.#dataGovernance.packManager.inspectPack(datasetPackId, input.packVersion)) !== undefined)
    ) {
      conflicts.push(`${datasetPackId}@${input.packVersion}`)
    }
    if (conflicts.length > 0) {
      throw new LakehouseModuleError(
        'IMMUTABLE_VERSION_CONFLICT',
        `Cannot overwrite existing immutable pipeline coordinates: ${conflicts.join(', ')}`,
        409,
        { conflicts },
      )
    }

    for (const coord of requiredCoords) {
      this.#inFlightCoordinates.add(coord.key)
    }

    const stagingRoot = join(this.#store.lakeRootDir, '.pipeline-staging', randomUUID())
    const candidateBlobKeys = new Set<string>()
    let tableVersionsBefore = new Map<string, number>()
    let createdBronze = false
    let createdSilver = false
    let createdCasePack: { readonly packId: string; readonly version: string } | undefined
    let createdDatasetPack: { readonly packId: string; readonly version: string } | undefined

    try {
      tableVersionsBefore = new Map(this.#store.listTables().map(table => [table.tableName, table.currentVersion]))
      await mkdir(stagingRoot, { recursive: true })

      // 1. Bronze Ingest
      const bronze = await ingestFhirBundleToBronze({
        bundle: input.bundle,
        datasetId: input.datasetId,
        version: input.version,
        title: input.title ?? `FHIR Clinical Cohort ${input.datasetId}`,
        ...(input.description === undefined ? {} : { description: input.description }),
        origin: input.origin,
        classification: input.classification,
        source: input.source,
        license: input.license,
        ...(input.deidentification === undefined ? {} : { deidentification: input.deidentification }),
        blobStore: this.#dataGovernance.blobStore,
        catalog: this.#dataGovernance.catalog,
      })
      createdBronze = true
      candidateBlobKeys.add(bronze.blobKey)

      // 2. Silver Promotion (R4->R5 + Data Contracts + SQL on FHIR -> DuckLake Parquet)
      const viewDefinitions = await loadCanonicalViewDefinitions(this.#viewDefinitionsDir)
      const silver = await promoteBronzeToSilver({
        bronzeAssetId: bronze.assetRecord.assetId,
        bronzeVersion: bronze.assetRecord.version,
        silverVersion: input.version,
        datasetId: input.datasetId,
        viewDefinitions,
        lakehouse: this.#store,
        blobStore: this.#dataGovernance.blobStore,
        catalog: this.#dataGovernance.catalog,
      })
      createdSilver = true
      const silverUri = silver.silverAssetRecord.manifest.storage.uri
      if (silverUri.startsWith('blob://')) {
        candidateBlobKeys.add(silverUri.slice('blob://'.length).replace(/^\/+/, ''))
      }
      for (const snap of silver.snapshots) {
        candidateBlobKeys.add(snap.parquetBlobKey)
      }

      // 3. Gold Case Pack
      const casePackStagingDir = join(stagingRoot, 'case-pack')
      const goldCase = await buildGoldenCasePackFromSilver({
        silverAssetId: silver.silverAssetRecord.assetId,
        silverVersion: silver.silverAssetRecord.version,
        packId: input.packId,
        version: input.packVersion,
        title: input.title ?? `Golden Case Pack ${input.packId}`,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
        ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
        ...(input.indexEncounterReference === undefined
          ? {}
          : { indexEncounterReference: input.indexEncounterReference }),
        ...(input.persona === undefined ? {} : { persona: input.persona }),
        snapshotAssetIds: silver.snapshots
          .map(s => s.catalogAssetId)
          .filter((id): id is string => id !== undefined),
        outputBundleDir: casePackStagingDir,
        blobStore: this.#dataGovernance.blobStore,
        catalog: this.#dataGovernance.catalog,
      })

      // Atomically install the verified Case Pack into DataPackManager so it can be pushed/exported/materialized.
      const installedCasePack = await this.#dataGovernance.packManager.installFromBundleDir(casePackStagingDir)
      createdCasePack = { packId: installedCasePack.packId, version: installedCasePack.version }

      // 4. Optional Gold Dataset Package from Lakehouse Parquet snapshots
      let goldDatasetPackage: FhirToGoldenCasePipelineResponse['goldDatasetPackage']
      if (input.buildDatasetPackage && datasetPackId !== undefined) {
        const datasetStagingDir = join(stagingRoot, 'dataset-package')
        const goldDataset = await buildDatasetPackageFromLakehouse({
          lakehouse: this.#store,
          tableSelections: silver.snapshots.map(s => ({
            tableName: s.tableName,
            version: s.snapshotVersion,
          })),
          viewDefinitions,
          packId: datasetPackId,
          version: input.packVersion,
          title: `${input.title ?? input.datasetId} (Analytical Parquet Dataset Package)`,
          origin: input.origin,
          classification: input.classification,
          source: input.source,
          license: input.license,
          ...(input.deidentification === undefined ? {} : { deidentification: input.deidentification }),
          outputBundleDir: datasetStagingDir,
          catalog: this.#dataGovernance.catalog,
        })
        const installedDataset = await this.#dataGovernance.packManager.installFromBundleDir(datasetStagingDir)
        createdDatasetPack = { packId: installedDataset.packId, version: installedDataset.version }
        goldDatasetPackage = {
          packId: installedDataset.packId,
          version: installedDataset.version,
          packKind: 'dataset-package',
          tableCount: goldDataset.includedSnapshots.length,
          installDir: installedDataset.installDir,
          manifestSha256: goldDataset.bundle.manifestSha256,
        }
      }

      // 5. Optional push to configured artifact remote (enforcing visibility gate!)
      let pushedRemote: FhirToGoldenCasePipelineResponse['pushedRemote']
      if (input.remoteId !== undefined) {
        if (this.#remoteDistribution === undefined) {
          throw new LakehouseModuleError(
            'MODULE_DISABLED',
            'Remote distribution plugin is disabled; cannot push golden case pack to a remote registry',
            503,
          )
        }
        const pushed = await this.#remoteDistribution.pushPack(input.remoteId, {
          packId: installedCasePack.packId,
          version: installedCasePack.version,
        })
        pushedRemote = {
          remoteId: pushed.remoteId,
          packId: pushed.packId,
          version: pushed.version,
        }
      }

      return {
        bronze: {
          assetId: bronze.assetRecord.assetId,
          version: bronze.assetRecord.version,
          sha256: bronze.sha256,
          byteLength: bronze.byteLength,
        },
        silver: {
          assetId: silver.silverAssetRecord.assetId,
          version: silver.silverAssetRecord.version,
          sourceNamespace: silver.sourceNamespace,
          r4ToR5Stats: silver.r4ToR5Stats,
          qualityPassed: silver.qualityReport.passed,
          snapshots: silver.snapshots.map(s => ({
            tableName: s.tableName,
            snapshotVersion: s.snapshotVersion,
            rowCount: s.rowCount,
            parquetSha256: s.parquetSha256,
            engineMode: s.engineMode,
          })),
        },
        goldCasePack: {
          packId: installedCasePack.packId,
          version: installedCasePack.version,
          packKind: 'case-pack',
          caseId: goldCase.goldenCase.caseId,
          caseType: goldCase.goldenCase.caseType,
          visibleHistoryCount: goldCase.goldenCase.externalHistory.timeline.length,
          installDir: installedCasePack.installDir,
          manifestSha256: goldCase.bundle.manifestSha256,
        },
        ...(goldDatasetPackage === undefined ? {} : { goldDatasetPackage }),
        ...(pushedRemote === undefined ? {} : { pushedRemote }),
      }
    } catch (error) {
      await this.#rollbackFailedPipeline({
        bronzeAssetId,
        silverAssetId,
        datasetVersion: input.version,
        createdBronze,
        createdSilver,
        ...(createdCasePack === undefined ? {} : { createdCasePack }),
        ...(createdDatasetPack === undefined ? {} : { createdDatasetPack }),
        tableVersionsBefore,
        candidateBlobKeys,
      })
      return rethrowMapped(error)
    } finally {
      for (const coord of requiredCoords) {
        this.#inFlightCoordinates.delete(coord.key)
      }
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  close(): void {
    this.#store.close()
  }
}
