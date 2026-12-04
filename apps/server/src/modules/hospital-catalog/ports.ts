import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { ReferenceProviderPort } from '@clinmesh/data-foundation/packs'
import type {
  OfflineReferenceInventoryList,
  OfflineReferenceInventoryQuery,
  ReferenceConcept,
  ReferenceDataReleaseList,
  ReferenceLaboratoryRecord,
  ReferenceLaboratorySourceDataset,
  ReferenceMedicalService,
  ReferenceMedicationProduct,
  ReferenceValueSetEntry,
} from '@clinmesh/contracts/reference-data'
import { createPortToken } from '../../kernel/index.ts'
import type {
  CompiledHospitalPack,
  HospitalBaseline,
} from './domain/hospital-pack-compiler.ts'

export type { CompiledHospitalPack, HospitalBaseline }

export interface ReferenceDataReader {
  offlineInventories?(input: OfflineReferenceInventoryQuery): OfflineReferenceInventoryList
  conceptById?(
    releaseId: string,
    domain: 'diagnosis' | 'laboratory',
    conceptId: string,
  ): ReferenceConcept | undefined
  concepts(
    releaseId: string,
    codings: readonly { code: string; system: string; version: string }[],
  ): ReferenceConcept[]
  list(): ReferenceDataReleaseList
  laboratoryRecord?(releaseId: string, conceptId: string): ReferenceLaboratoryRecord | undefined
  medicalServices(releaseId: string): ReferenceMedicalService[]
  medicationProducts(
    releaseId: string,
    codings?: readonly { code: string; system: string; version?: string }[],
  ): ReferenceMedicationProduct[]
  medicationProductById?(
    releaseId: string,
    productId: string,
  ): ReferenceMedicationProduct | undefined
  searchConcepts?(
    releaseId: string,
    domain: 'diagnosis' | 'laboratory',
    input: { page: number; pageSize: number; query?: string },
  ): { items: ReferenceConcept[]; total: number }
  searchLaboratoryRecords?(
    releaseId: string,
    input: {
      page: number
      pageSize: number
      panelOnly?: boolean
      query?: string
      sourceDataset?: ReferenceLaboratorySourceDataset
    },
  ): { items: ReferenceLaboratoryRecord[]; total: number }
  searchMedicationProducts?(
    releaseId: string,
    input: { page: number; pageSize: number; query?: string },
  ): { items: ReferenceMedicationProduct[]; total: number }
  valueSetEntries(releaseId: string): ReferenceValueSetEntry[]
}

export class ReferenceDataError extends Error {
  readonly code:
    | 'REFERENCE_DATA_UNAVAILABLE'
    | 'REFERENCE_RELEASE_AMBIGUOUS'
    | 'REFERENCE_RELEASE_NOT_FOUND'
    | 'ROLE_NOT_ALLOWED'
  readonly status: 403 | 503

  constructor(
    code: ReferenceDataError['code'],
    message: string,
  ) {
    super(message)
    this.name = 'ReferenceDataError'
    this.code = code
    this.status = code === 'ROLE_NOT_ALLOWED' ? 403 : 503
  }
}

export class LaboratoryServicePublisherError extends Error {
  readonly code: string
  readonly status: 403 | 404 | 409 | 503

  constructor(code: string, message: string, status: 403 | 404 | 409 | 503) {
    super(message)
    this.name = 'LaboratoryServicePublisherError'
    this.code = code
    this.status = status
  }
}

export interface EpochPackBinding {
  readonly scope: string
  readonly workspaceId: string
  readonly epoch: string
  readonly hospitalPackId: string
  readonly hospitalPackVersion: string
  readonly referencePackId?: string
  readonly referencePackVersion?: string
  readonly boundAt: string
}

export interface SwitchWorkspaceHospitalPackInput {
  readonly workspaceId?: string
  readonly scope?: string
  readonly packId: string
  readonly version: string
  readonly pack?: CompiledHospitalPack
  readonly packDir?: string
  readonly activatedBy?: string
  readonly notes?: string
}

export interface WorkspacePackSwitchResult {
  readonly workspaceId: string
  readonly scope: string
  readonly packId: string
  readonly version: string
  readonly contentHash: string
  readonly effectiveFor: 'next-epoch'
}

export interface HospitalCatalogPort {
  attachCatalogStore(catalog: DataCatalogStore): void
  registerPackPayloadResolver(resolver: (packId: string, version: string) => string | undefined): void
  registerCompiledPack(pack: CompiledHospitalPack): void
  getCompiledPack(packId: string, version: string): CompiledHospitalPack | undefined
  getActivePack(workspaceId?: string): CompiledHospitalPack
  getEpochBoundPack(workspaceId: string, epoch: string): CompiledHospitalPack | undefined
  createBaselineForWorkspace(
    workspaceId: string,
    medicationProducts: readonly ReferenceMedicationProduct[],
    medicalServices: readonly ReferenceMedicalService[],
    valueSetEntries: readonly ReferenceValueSetEntry[],
  ): HospitalBaseline
  createBaselineForEpoch(
    workspaceId: string,
    epoch: string,
    medicationProducts: readonly ReferenceMedicationProduct[],
    medicalServices: readonly ReferenceMedicalService[],
    valueSetEntries: readonly ReferenceValueSetEntry[],
  ): HospitalBaseline
  bindEpochPack(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly pack?: CompiledHospitalPack
    readonly referenceReleaseId?: string
    readonly activatedBy?: string
  }): EpochPackBinding
  getEpochPackBinding(workspaceId: string, epoch: string): EpochPackBinding | undefined
  switchWorkspacePack(input: SwitchWorkspaceHospitalPackInput): WorkspacePackSwitchResult
  snapshotWorkspaceOverride?(workspaceId: string): string | undefined
  restoreWorkspaceOverride?(workspaceId: string, previousKey: string | undefined): void
  readonly referenceProvider: ReferenceProviderPort
}

export const HOSPITAL_CATALOG_PORT = createPortToken<HospitalCatalogPort>('hospital-catalog.service', {
  owner: 'hospital-catalog',
  description: 'Declarative Hospital Configuration Pack resolution, Epoch version freeze, and local hospital catalogs',
})

export const REFERENCE_PROVIDER_PORT = createPortToken<ReferenceProviderPort>('hospital-catalog.reference-provider', {
  owner: 'hospital-catalog',
  description: 'Decoupled ReferenceProviderPort backed by SQLite reference data or built-in fixtures',
})
