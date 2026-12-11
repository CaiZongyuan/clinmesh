import { deriveReferenceMedicationRoutes } from '@clinmesh/core/medication-safety'
import {
  offlineReferenceInventoryListSchema,
  offlineReferenceInventoryQuerySchema,
  referenceDataProvenanceSchema,
  referenceDataReleaseListSchema,
  referenceDiagnosisCatalogSearchSchema,
  referenceLaboratoryCatalogSearchSchema,
  referenceMedicationCatalogSearchSchema,
  type OfflineReferenceInventoryList,
  type ReferenceConcept,
  type ReferenceDataReleaseList,
  type ReferenceDataReleaseSummary,
  type ReferenceLaboratoryRecord,
  type ReferenceLaboratorySourceDataset,
  type ReferenceMedicationCatalogItem,
} from '@clinmesh/contracts/reference-data'
import type { ActorContext } from '../../../kernel/index.ts'
import {
  syntheticNhcMedicalServiceSnapshot,
  syntheticWstValueSetSnapshot,
} from '../domain/medical-service-snapshot.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../domain/medication-product-snapshot.ts'
import { ReferenceDataError, type ReferenceDataReader } from '../ports.ts'

const BUILTIN_RELEASE_CONTENT_HASH = 'dc2a6864f95e3dcf764eabb70f1a493c4c72d1155c309c0975d192894dbc8035'
const BUILTIN_RELEASE_ID = 'clinmesh-hospital-reference-fixture-2026-08-28'

function builtinReferenceData(): ReferenceDataReleaseList {
  // These hashes pin the synthetic hospital reference manifest; changing a source requires a new release ID.
  return referenceDataReleaseListSchema.parse({
    items: [{
      conceptCount: 0,
      contentHash: BUILTIN_RELEASE_CONTENT_HASH,
      createdAt: '2026-08-28T00:00:00.000Z',
      medicationProductCount: syntheticNhsaMedicationProductSnapshot.length,
      releaseId: BUILTIN_RELEASE_ID,
      schemaVersion: '1',
      serviceCount: syntheticNhcMedicalServiceSnapshot.length,
      sourceCount: 3,
      sources: [{
        artifactFormat: 'nhsa-medication-product-csv',
        acquisitionMethod: 'generated',
        checksum: '1bfa500d86b812895011ee6ef490789a249589cb46ceae17b9b01b8a01d91088',
        importDiagnostics: {
          acceptedCount: syntheticNhsaMedicationProductSnapshot.length,
          rejectedCount: 0,
          warnings: [],
        },
        licenseId: 'LicenseRef-ClinMesh-Proprietary',
        recordCount: syntheticNhsaMedicationProductSnapshot.length,
        retrievedAt: '2026-08-28T00:00:00.000Z',
        sourceId: 'clinmesh-synthetic-nhsa-medication-products',
        sourceUrl: 'https://github.com/CaiZongyuan/clinmesh/issues/47',
        upstreamVersion: 'nhsa-medication-products-2026-08-07',
      }, {
        acquisitionMethod: 'generated',
        artifactFormat: 'nhc-medical-service-csv',
        checksum: 'fe44f14ae5bf5c6587d6b09457524aaaeaa16ddcbbf60245cbadaadf272750e7',
        importDiagnostics: {
          acceptedCount: syntheticNhcMedicalServiceSnapshot.length,
          rejectedCount: 0,
          warnings: [],
        },
        licenseId: 'LicenseRef-ClinMesh-Proprietary',
        recordCount: syntheticNhcMedicalServiceSnapshot.length,
        retrievedAt: '2026-08-28T00:00:00.000Z',
        sourceId: 'clinmesh-synthetic-nhc-medical-services',
        sourceUrl: 'https://github.com/CaiZongyuan/clinmesh/issues/48',
        upstreamVersion: 'nhc-medical-services-2026-08-28',
      }, {
        acquisitionMethod: 'generated',
        artifactFormat: 'wst-value-set-csv',
        checksum: '36fc6be3ab504b8f48f1cacedaac2aaae42c648ee8cd2bb6cded99a130b05a13',
        importDiagnostics: {
          acceptedCount: syntheticWstValueSetSnapshot.length,
          rejectedCount: 0,
          warnings: [],
        },
        licenseId: 'LicenseRef-ClinMesh-Proprietary',
        recordCount: syntheticWstValueSetSnapshot.length,
        retrievedAt: '2026-08-28T00:00:00.000Z',
        sourceId: 'clinmesh-synthetic-wst-value-set',
        sourceUrl: 'https://github.com/CaiZongyuan/clinmesh/issues/48',
        upstreamVersion: 'WS-T-CM-2026',
      }],
      status: 'published',
      valueSetEntryCount: syntheticWstValueSetSnapshot.length,
    }],
  })
}

export class ReferenceDataService {
  readonly #activeReleaseId: string | undefined
  readonly #inventoryReader: Pick<ReferenceDataReader, 'offlineInventories'> | undefined
  readonly #reader: ReferenceDataReader | undefined
  readonly #historicalReader: Pick<ReferenceDataReader, 'conceptById'> | undefined
  readonly #auditInventoryRead: ((context: ActorContext, outcome: 'success' | 'failed', inventoryIds: string[]) => void) | undefined

  constructor(
    reader?: ReferenceDataReader,
    activeReleaseId?: string,
    auditInventoryRead?: (context: ActorContext, outcome: 'success' | 'failed', inventoryIds: string[]) => void,
    inventoryReader: Pick<ReferenceDataReader, 'offlineInventories'> | undefined = reader,
    historicalReader?: Pick<ReferenceDataReader, 'conceptById'>,
  ) {
    this.#activeReleaseId = activeReleaseId
    this.#inventoryReader = inventoryReader
    this.#reader = reader
    this.#historicalReader = historicalReader
    this.#auditInventoryRead = auditInventoryRead
  }

  offlineInventories(context: ActorContext, input: unknown) {
    let result: OfflineReferenceInventoryList
    try {
      if (context.roleCode !== 'administrator') {
        throw new ReferenceDataError('ROLE_NOT_ALLOWED', 'Only an administrator can read offline reference inventories')
      }
      const query = offlineReferenceInventoryQuerySchema.parse(input)
      result = offlineReferenceInventoryListSchema.parse(
        this.#inventoryReader?.offlineInventories?.(query) ?? { items: [], ...query, total: 0 },
      )
    } catch (error) {
      this.#auditInventoryRead?.(context, 'failed', [])
      throw error
    }
    this.#auditInventoryRead?.(context, 'success', result.items.map(item => item.inventoryId))
    return result
  }

  list(context: ActorContext): ReferenceDataReleaseList {
    if (context.roleCode !== 'administrator') {
      throw new ReferenceDataError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can read Reference Data releases',
      )
    }
    return this.#releases()
  }

  current(): ReferenceDataReleaseList['items'][number] {
    return this.#catalogRelease()
  }

  provenance() {
    const release = this.current()
    return referenceDataProvenanceSchema.parse({
      contentHash: release.contentHash,
      releaseId: release.releaseId,
    })
  }

  searchDiagnoses(
    context: ActorContext,
    input: { page: number; pageSize: number; query?: string | undefined; conceptId?: string | undefined },
  ) {
    this.#assertDiagnosisReader(context)
    const release = this.#catalogRelease()
    if (input.conceptId !== undefined) {
      const concept = this.diagnosisById(context, input.conceptId)
      return referenceDiagnosisCatalogSearchSchema.parse({ items: concept === undefined ? [] : [concept], total: concept === undefined ? 0 : 1, page: 1, pageSize: input.pageSize, releaseId: release.releaseId })
    }
    const result = this.#reader?.searchConcepts === undefined
      ? { items: [], total: 0 }
      : this.#reader.searchConcepts(release.releaseId, 'diagnosis', { page: input.page, pageSize: input.pageSize, ...(input.query === undefined ? {} : { query: input.query }) })
    return referenceDiagnosisCatalogSearchSchema.parse({
      ...result,
      page: input.page,
      pageSize: input.pageSize,
      releaseId: release.releaseId,
    })
  }

  searchLaboratory(
    context: ActorContext,
    input: { page: number; pageSize: number; query?: string },
  ) {
    this.#assertCatalogReader(context)
    const release = this.#catalogRelease()
    const result = this.#reader?.searchConcepts === undefined
      ? { items: [], total: 0 }
      : this.#reader.searchConcepts(release.releaseId, 'laboratory', input)
    return referenceLaboratoryCatalogSearchSchema.parse({
      ...result,
      page: input.page,
      pageSize: input.pageSize,
      releaseId: release.releaseId,
    })
  }

  laboratoryRecord(context: ActorContext, conceptId: string): ReferenceLaboratoryRecord | undefined {
    this.#assertCatalogReader(context)
    const release = this.#catalogRelease()
    return this.#reader?.laboratoryRecord?.(release.releaseId, conceptId)
  }

  laboratoryRecordFromRelease(
    context: ActorContext,
    releaseId: string,
    conceptId: string,
  ): ReferenceLaboratoryRecord | undefined {
    if (context.roleCode !== 'administrator') {
      throw new ReferenceDataError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can configure Laboratory Services',
      )
    }
    const releaseExists = this.#releases().items.some(item => item.releaseId === releaseId)
    if (!releaseExists) {
      throw new ReferenceDataError(
        'REFERENCE_RELEASE_NOT_FOUND',
        'The Laboratory Service publication Reference Release was not found',
      )
    }
    return this.#reader?.laboratoryRecord?.(releaseId, conceptId)
  }

  searchLaboratoryCandidates(
    context: ActorContext,
    input: {
      page: number
      pageSize: number
      panelOnly?: boolean
      query?: string
      sourceDataset?: ReferenceLaboratorySourceDataset
    },
  ) {
    if (context.roleCode !== 'administrator') {
      throw new ReferenceDataError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can configure Laboratory Services',
      )
    }
    const release = this.#catalogRelease()
    const result = this.#reader?.searchLaboratoryRecords === undefined
      ? { items: [], total: 0 }
      : this.#reader.searchLaboratoryRecords(release.releaseId, input)
    return { ...result, referenceReleaseId: release.releaseId }
  }

  searchMedications(
    context: ActorContext,
    input: { page: number; pageSize: number; query?: string; productId?: string },
  ) {
    this.#assertCatalogReader(context)
    const release = this.#catalogRelease()
    if (input.productId !== undefined) {
      const product = this.medicationById(context, input.productId)
      return referenceMedicationCatalogSearchSchema.parse({ items: product === undefined ? [] : [product], total: product === undefined ? 0 : 1, page: 1, pageSize: input.pageSize, releaseId: release.releaseId })
    }
    const result = this.#reader?.searchMedicationProducts === undefined
      ? this.#searchBuiltinMedications(input)
      : this.#reader.searchMedicationProducts(release.releaseId, input)
    return referenceMedicationCatalogSearchSchema.parse({
      ...result,
      items: result.items.map(item => ({ ...item, ...deriveReferenceMedicationRoutes(item) })),
      page: input.page,
      pageSize: input.pageSize,
      releaseId: release.releaseId,
    })
  }

  diagnosisById(context: ActorContext, conceptId: string): ReferenceConcept | undefined {
    this.#assertDiagnosisReader(context)
    const release = this.#catalogRelease()
    const concept = this.#reader?.conceptById?.(release.releaseId, 'diagnosis', conceptId)
    return concept?.status === 'active' ? concept : undefined
  }

  /** 病案审核按确认时冻结的 Release 核验，不随当前启用目录切换。 */
  diagnosisInRelease(releaseId: string, conceptId: string): ReferenceConcept | undefined {
    return this.#reader?.conceptById?.(releaseId, 'diagnosis', conceptId)
      ?? this.#historicalReader?.conceptById?.(releaseId, 'diagnosis', conceptId)
  }

  /** 判断编码是否属于当前启用参考发行版中的有效诊断概念（不依赖固定编码前缀）。 */
  hasActiveDiagnosisCode(code: string): boolean {
    if (this.#reader === undefined) return false
    let release: ReferenceDataReleaseSummary
    try {
      release = this.#catalogRelease()
    } catch {
      return false
    }
    const direct = this.#reader.conceptById?.(release.releaseId, 'diagnosis', code)
    if (direct?.status === 'active') return true
    if (this.#reader.searchConcepts === undefined) return false
    const searched = this.#reader.searchConcepts(release.releaseId, 'diagnosis', {
      page: 1,
      pageSize: 50,
      query: code,
    })
    return searched.items.some(item => item.status === 'active' && (item.code === code || item.id === code))
  }

  laboratoryById(context: ActorContext, conceptId: string): ReferenceConcept | undefined {
    this.#assertCatalogReader(context)
    const release = this.#catalogRelease()
    const concept = this.#reader?.conceptById?.(release.releaseId, 'laboratory', conceptId)
    return concept?.status === 'active' ? concept : undefined
  }

  medicationById(
    context: ActorContext,
    productId: string,
  ): ReferenceMedicationCatalogItem | undefined {
    this.#assertCatalogReader(context)
    const release = this.#catalogRelease()
    const product = this.#reader?.medicationProductById === undefined
      ? syntheticNhsaMedicationProductSnapshot.find(item => item.id === productId)
      : this.#reader.medicationProductById(release.releaseId, productId)
    return product?.status === 'active'
      ? { ...product, ...deriveReferenceMedicationRoutes(product) }
      : undefined
  }

  #assertDiagnosisReader(context: ActorContext) {
    if (context.roleCode === 'inpatient-doctor') return
    this.#assertCatalogReader(context)
  }

  #assertCatalogReader(context: ActorContext): void {
    if (!['administrator', 'outpatient-doctor', 'inpatient-doctor'].includes(context.roleCode)) {
      throw new ReferenceDataError(
        'ROLE_NOT_ALLOWED',
        'This role cannot read the clinical Reference catalogs',
      )
    }
  }

  #catalogRelease(): ReferenceDataReleaseSummary {
    if (this.#reader === undefined) return builtinReferenceData().items[0]!
    const releases = this.#reader.list().items
    const releaseId = this.#activeReleaseId
    if (releaseId !== undefined) {
      const release = releases.find(item => item.releaseId === releaseId)
      if (release === undefined) {
        throw new ReferenceDataError(
          'REFERENCE_RELEASE_NOT_FOUND',
          'The configured current Reference Data Release was not found; run pnpm reference:sync to materialize the locked release',
        )
      }
      return release
    }
    if (releases.length === 1) return releases[0]!
    if (releases.length === 0) {
      throw new ReferenceDataError(
        'REFERENCE_DATA_UNAVAILABLE',
        'No published Reference Data Release is available',
      )
    }
    throw new ReferenceDataError(
      'REFERENCE_RELEASE_AMBIGUOUS',
      'A current Reference Data Release must be configured when multiple releases exist',
    )
  }

  #searchBuiltinMedications(input: { page: number; pageSize: number; query?: string }) {
    const query = input.query?.toLocaleLowerCase('zh-CN')
    const items = syntheticNhsaMedicationProductSnapshot.filter(product => (
      query === undefined
      || [product.code, product.genericName, product.brandName, product.manufacturer]
        .some(value => value?.toLocaleLowerCase('zh-CN').includes(query) === true)
    )).toSorted((left, right) => (
      left.genericName.localeCompare(right.genericName, 'zh-CN')
      || left.code.localeCompare(right.code)
      || left.id.localeCompare(right.id)
    ))
    return {
      items: items.slice((input.page - 1) * input.pageSize, input.page * input.pageSize),
      total: items.length,
    }
  }

  #releases(): ReferenceDataReleaseList {
    const releases = this.#reader?.list()
    if (releases === undefined || releases.items.length === 0) return builtinReferenceData()
    if (releases.items.some(release => (
      release.medicationProductCount > 0
      && release.serviceCount > 0
      && release.valueSetEntryCount > 0
    ))) return releases
    const builtin = builtinReferenceData().items[0]!
    return referenceDataReleaseListSchema.parse({
      items: [
        ...releases.items,
        ...(releases.items.some(release => release.releaseId === builtin.releaseId) ? [] : [builtin]),
      ],
    })
  }
}
