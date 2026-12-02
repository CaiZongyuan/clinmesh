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
import { DataGovernanceError, type DataGovernancePort } from '../../data-governance/ports.ts'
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
  readonly #store: ClinicalLakehouseStore
  readonly #viewDefinitionsDir: string

  constructor(options: LakehouseServiceOptions) {
    this.#dataGovernance = options.dataGovernance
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

  async runFhirToGoldenCasePipeline(
    rawInput: LakehouseFhirToGoldenCaseRequest,
  ): Promise<FhirToGoldenCasePipelineResponse> {
    const input = lakehouseFhirToGoldenCaseRequestSchema.parse(rawInput)
    const stagingRoot = join(this.#store.lakeRootDir, '.pipeline-staging', randomUUID())
    await mkdir(stagingRoot, { recursive: true })

    try {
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

      // 4. Optional Gold Dataset Package from Lakehouse Parquet snapshots
      let goldDatasetPackage: FhirToGoldenCasePipelineResponse['goldDatasetPackage']
      if (input.buildDatasetPackage) {
        const datasetPackId = input.datasetPackageId ?? `${input.packId}-dataset`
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
        const pushed = await this.#dataGovernance.pushPack(input.remoteId, {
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
      rethrowMapped(error)
    } finally {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  close(): void {
    this.#store.close()
  }
}
