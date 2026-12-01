import type {
  ReferenceCodeRecord,
  ReferenceDomain,
  ReferenceProviderPort,
  ReferenceReleaseMetadata,
  ReferenceSearchPage,
  ReferenceSearchQuery,
} from '@clinmesh/data-foundation/packs'
import type { ReferenceDataReleaseSummary } from '@clinmesh/contracts/reference-data'
import {
  syntheticNhcMedicalServiceSnapshot,
} from '../../../application/scenario-data/medical-service-snapshot.ts'
import {
  syntheticNhsaMedicationProductSnapshot,
} from '../../../application/scenario-data/medication-product-snapshot.ts'
import type { ReferenceDataReader } from '../ports.ts'

const BUILTIN_RELEASE_ID = 'clinmesh-hospital-reference-fixture-2026-08-28'
const BUILTIN_CONTENT_HASH = 'bc1e7ca7e11e31851acd651705ab627b45ff459c79dcca3aa1ebb32c81ae0b5e'

function normalizePagination(query: ReferenceSearchQuery): { page: number; pageSize: number } {
  const page = query.page !== undefined && Number.isInteger(query.page) && query.page >= 1 ? query.page : 1
  const pageSize = query.pageSize !== undefined && Number.isInteger(query.pageSize) && query.pageSize >= 1
    ? Math.min(query.pageSize, 100)
    : 20
  return { page, pageSize }
}

function mapReleaseSummary(providerId: string, release: ReferenceDataReleaseSummary): ReferenceReleaseMetadata {
  const domains: ReferenceDomain[] = []
  if (release.conceptCount > 0) domains.push('diagnosis', 'laboratory')
  if (release.medicationProductCount > 0) domains.push('medication')
  if (release.serviceCount > 0) domains.push('service')
  if (release.valueSetEntryCount > 0) domains.push('unit')
  if (domains.length === 0) domains.push('other')
  return {
    providerId,
    releaseId: release.releaseId,
    version: release.schemaVersion,
    country: 'CN',
    locale: 'zh-CN',
    contentHash: release.contentHash,
    publishedAt: release.createdAt,
    domains,
  }
}

/**
 * Decoupled `ReferenceProviderPort` backed by the read-only SQLite reference
 * repository (cn-health) with graceful fallback to built-in synthetic fixtures.
 */
export class SqliteReferenceProvider implements ReferenceProviderPort {
  readonly providerId: string
  readonly #reader: ReferenceDataReader | undefined
  readonly #defaultReleaseId: string | undefined

  constructor(options: {
    readonly reader?: ReferenceDataReader | undefined
    readonly defaultReleaseId?: string | undefined
    readonly providerId?: string | undefined
  } = {}) {
    this.#reader = options.reader
    this.#defaultReleaseId = options.defaultReleaseId
    this.providerId = options.providerId ?? (options.reader !== undefined ? 'cn-health-sqlite' : 'clinmesh-builtin-reference')
  }

  #resolveReleaseId(requested?: string): string {
    if (requested !== undefined) return requested
    if (this.#defaultReleaseId !== undefined) return this.#defaultReleaseId
    const releases = this.#reader?.list().items ?? []
    if (releases.length > 0) return releases[0]!.releaseId
    return BUILTIN_RELEASE_ID
  }

  async listReleases(): Promise<readonly ReferenceReleaseMetadata[]> {
    const releases = this.#reader?.list().items ?? []
    if (releases.length === 0) {
      return [{
        providerId: this.providerId,
        releaseId: BUILTIN_RELEASE_ID,
        version: '1',
        country: 'CN',
        locale: 'zh-CN',
        contentHash: BUILTIN_CONTENT_HASH,
        publishedAt: '2026-08-28T00:00:00.000Z',
        domains: ['medication', 'service', 'unit'],
      }]
    }
    return releases.map(item => mapReleaseSummary(this.providerId, item))
  }

  async getReleaseMetadata(releaseId?: string): Promise<ReferenceReleaseMetadata | undefined> {
    const releases = await this.listReleases()
    const targetId = this.#resolveReleaseId(releaseId)
    return releases.find(item => item.releaseId === targetId)
  }

  async lookupDiagnosis(query: ReferenceSearchQuery, releaseId?: string): Promise<ReferenceSearchPage> {
    const resolvedReleaseId = this.#resolveReleaseId(releaseId)
    const { page, pageSize } = normalizePagination(query)
    const searchQuery = query.code ?? query.query
    const result = this.#reader?.searchConcepts?.(resolvedReleaseId, 'diagnosis', {
      page,
      pageSize,
      ...(searchQuery === undefined ? {} : { query: searchQuery }),
    }) ?? { items: [], total: 0 }

    const items: ReferenceCodeRecord[] = result.items
      .filter(item => query.system === undefined || item.system === query.system)
      .map(item => ({
        id: item.id,
        code: item.code,
        display: item.display,
        system: item.system,
        version: item.version,
        domain: 'diagnosis' as const,
        status: item.status === 'active' ? 'active' : 'inactive',
        metadata: { sourceLocator: item.sourceLocator },
      }))

    return { releaseId: resolvedReleaseId, items, total: result.total, page, pageSize }
  }

  async lookupMedication(query: ReferenceSearchQuery, releaseId?: string): Promise<ReferenceSearchPage> {
    const resolvedReleaseId = this.#resolveReleaseId(releaseId)
    const { page, pageSize } = normalizePagination(query)
    const searchQuery = query.code ?? query.query

    if (this.#reader?.searchMedicationProducts !== undefined) {
      const result = this.#reader.searchMedicationProducts(resolvedReleaseId, {
        page,
        pageSize,
        ...(searchQuery === undefined ? {} : { query: searchQuery }),
      })
      const items: ReferenceCodeRecord[] = result.items
        .filter(item => query.system === undefined || item.system === query.system)
        .map(item => ({
          id: item.id,
          code: item.code,
          display: item.genericName,
          system: item.system,
          version: item.version,
          domain: 'medication' as const,
          status: item.status === 'active' ? 'active' : 'inactive',
          metadata: {
            brandName: item.brandName,
            dosageForm: item.dosageForm,
            strength: item.strength,
            manufacturer: item.manufacturer,
            approvalNumber: item.approvalNumber,
          },
        }))
      return { releaseId: resolvedReleaseId, items, total: result.total, page, pageSize }
    }

    const q = searchQuery?.toLocaleLowerCase('zh-CN')
    const filtered = syntheticNhsaMedicationProductSnapshot.filter(product => (
      (query.system === undefined || product.system === query.system)
      && (q === undefined || [product.code, product.genericName, product.brandName, product.manufacturer]
        .some(value => value?.toLocaleLowerCase('zh-CN').includes(q) === true))
    ))
    const slice = filtered.slice((page - 1) * pageSize, page * pageSize)
    return {
      releaseId: resolvedReleaseId,
      items: slice.map(item => ({
        id: item.id,
        code: item.code,
        display: item.genericName,
        system: item.system,
        version: item.version,
        domain: 'medication' as const,
        status: item.status === 'active' ? 'active' : 'inactive',
        metadata: {
          brandName: item.brandName,
          dosageForm: item.dosageForm,
          strength: item.strength,
          manufacturer: item.manufacturer,
          approvalNumber: item.approvalNumber,
        },
      })),
      total: filtered.length,
      page,
      pageSize,
    }
  }

  async lookupLaboratoryOrService(
    domain: 'laboratory' | 'service',
    query: ReferenceSearchQuery,
    releaseId?: string,
  ): Promise<ReferenceSearchPage> {
    const resolvedReleaseId = this.#resolveReleaseId(releaseId)
    const { page, pageSize } = normalizePagination(query)
    const searchQuery = query.code ?? query.query

    if (domain === 'laboratory') {
      const result = this.#reader?.searchConcepts?.(resolvedReleaseId, 'laboratory', {
        page,
        pageSize,
        ...(searchQuery === undefined ? {} : { query: searchQuery }),
      }) ?? { items: [], total: 0 }
      return {
        releaseId: resolvedReleaseId,
        items: result.items
          .filter(item => query.system === undefined || item.system === query.system)
          .map(item => ({
            id: item.id,
            code: item.code,
            display: item.display,
            system: item.system,
            version: item.version,
            domain: 'laboratory' as const,
            status: item.status === 'active' ? 'active' : 'inactive',
            metadata: { sourceLocator: item.sourceLocator },
          })),
        total: result.total,
        page,
        pageSize,
      }
    }

    const allServices = this.#reader !== undefined
      ? this.#reader.medicalServices(resolvedReleaseId)
      : syntheticNhcMedicalServiceSnapshot
    const q = searchQuery?.toLocaleLowerCase('zh-CN')
    const filtered = allServices.filter(svc => (
      (query.system === undefined || svc.system === query.system)
      && (q === undefined || svc.code.toLocaleLowerCase('zh-CN').includes(q) || svc.display.toLocaleLowerCase('zh-CN').includes(q))
    ))
    const slice = filtered.slice((page - 1) * pageSize, page * pageSize)
    return {
      releaseId: resolvedReleaseId,
      items: slice.map(svc => ({
        id: svc.id,
        code: svc.code,
        display: svc.display,
        system: svc.system,
        version: svc.version,
        domain: 'service' as const,
        status: svc.status === 'active' ? 'active' : 'inactive',
        metadata: {
          billingUnitCode: svc.billingUnitCode,
          categoryCode: svc.categoryCode,
        },
      })),
      total: filtered.length,
      page,
      pageSize,
    }
  }

  async getByCode(
    domain: ReferenceDomain,
    code: string,
    options?: { readonly system?: string; readonly releaseId?: string },
  ): Promise<ReferenceCodeRecord | undefined> {
    if (domain === 'diagnosis') {
      const page = await this.lookupDiagnosis(
        { code, ...(options?.system === undefined ? {} : { system: options.system }), page: 1, pageSize: 20 },
        options?.releaseId,
      )
      return page.items.find(item => item.code === code)
    }
    if (domain === 'medication') {
      const page = await this.lookupMedication(
        { code, ...(options?.system === undefined ? {} : { system: options.system }), page: 1, pageSize: 20 },
        options?.releaseId,
      )
      return page.items.find(item => item.code === code)
    }
    if (domain === 'laboratory' || domain === 'service') {
      const page = await this.lookupLaboratoryOrService(
        domain,
        { code, ...(options?.system === undefined ? {} : { system: options.system }), page: 1, pageSize: 20 },
        options?.releaseId,
      )
      return page.items.find(item => item.code === code)
    }
    return undefined
  }
}
