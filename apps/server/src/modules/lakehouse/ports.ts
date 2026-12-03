import type {
  LakehouseQueryResult,
  LakehouseSnapshotRecord,
  LakehouseStatus,
  LakehouseTableSummary,
} from '@clinmesh/data-foundation/lakehouse'
import { createPortToken } from '../../kernel/index.ts'
import {
  LakehouseModuleError,
  type LakehouseFhirToGoldenCaseRequest,
  type LakehouseQueryBody,
} from './domain/schemas.ts'

export { LakehouseModuleError }

export interface FhirToGoldenCasePipelineResponse {
  readonly bronze: {
    readonly assetId: string
    readonly version: string
    readonly sha256: string
    readonly byteLength: number
  }
  readonly silver: {
    readonly assetId: string
    readonly version: string
    readonly sourceNamespace: string
    readonly r4ToR5Stats: {
      readonly resourceCount: number
      readonly encounterPeriodsMapped: number
      readonly encounterReasonsMapped: number
      readonly encounterClassesMapped: number
      readonly medicationConceptsMapped: number
    }
    readonly qualityPassed: boolean
    readonly snapshots: readonly {
      readonly tableName: string
      readonly snapshotVersion: number
      readonly rowCount: number
      readonly parquetSha256: string
      readonly engineMode: string
    }[]
  }
  readonly goldCasePack: {
    readonly packId: string
    readonly version: string
    readonly packKind: 'case-pack'
    readonly caseId: string
    readonly caseType: 'follow-up' | 'new-problem' | 'preventive'
    readonly visibleHistoryCount: number
    readonly installDir: string
    readonly manifestSha256: string
  }
  readonly goldDatasetPackage?: {
    readonly packId: string
    readonly version: string
    readonly packKind: 'dataset-package'
    readonly tableCount: number
    readonly installDir: string
    readonly manifestSha256: string
  }
  readonly pushedRemote?: {
    readonly remoteId: string
    readonly packId: string
    readonly version: string
  }
}

export interface LakehousePort {
  getStatus(): Promise<LakehouseStatus>
  listTables(): LakehouseTableSummary[]
  listSnapshots(tableName: string): LakehouseSnapshotRecord[]
  queryTable(tableName: string, query?: LakehouseQueryBody): Promise<LakehouseQueryResult>
  runFhirToGoldenCasePipeline(
    input: LakehouseFhirToGoldenCaseRequest,
  ): Promise<FhirToGoldenCasePipelineResponse>
  close(): void
}

export const LAKEHOUSE_PORT = createPortToken<LakehousePort>('lakehouse.service', {
  owner: 'lakehouse',
  description: 'Optional L4 embedded DuckDB/DuckLake Parquet analytical lakehouse and FHIR-to-Golden-Case pipeline',
})
