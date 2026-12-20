import {
  inpatientCatalogSearchInputSchema,
  inpatientCatalogSearchSchema,
  type InpatientCatalogCandidate,
} from '@clinmesh/contracts/inpatient-clinical'
import type { z } from 'zod'
import type { ActorContext, ClinMeshDatabase, CommandExecutor } from '../../../kernel/index.ts'
import {
  inpatientLaboratoryConfiguration,
  inpatientMedicationMissingFields,
} from '../domain/inpatient-catalog-config.ts'
import { HospitalCatalogRepository, type CatalogSearchRow } from '../infra/hospital-catalog-repository.ts'
import type { ReferenceDataService } from './reference-data-service.ts'

export interface InpatientCatalogSearchOwner {
  readonly database?: ClinMeshDatabase | undefined
  readonly repository?: HospitalCatalogRepository | undefined
  readonly inTransaction?: (() => boolean) | undefined
  readonly commands: CommandExecutor
  readonly referenceData: ReferenceDataService
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  readonly orders: {
    medications(context: ActorContext, ids?: string[]): ReadonlyArray<InpatientCatalogCandidate['medication']>
  }
}

/** 共享目录候选按真实来源分别分页，写入身份只来自可用的院内配置。 */
export class InpatientCatalogSearch {
  readonly #repository: HospitalCatalogRepository
  #assertReadRoleOverride: ((context: ActorContext, roles: readonly string[]) => void) | undefined
  #ordersMedicationsOverride:
    | ((context: ActorContext, ids?: string[]) => ReadonlyArray<InpatientCatalogCandidate['medication']>)
    | undefined

  constructor(readonly owner: InpatientCatalogSearchOwner) {
    if (owner.repository !== undefined) {
      this.#repository = owner.repository
    } else if (owner.database !== undefined) {
      this.#repository = new HospitalCatalogRepository(owner.database)
    } else {
      throw new Error('InpatientCatalogSearch requires either repository or database')
    }
  }

  attachReadRoleGuard(guard: ((context: ActorContext, roles: readonly string[]) => void) | undefined): void {
    this.#assertReadRoleOverride = guard
  }

  attachOrdersMedicationsReader(
    reader: ((context: ActorContext, ids?: string[]) => ReadonlyArray<InpatientCatalogCandidate['medication']>) | undefined,
  ): void {
    this.#ordersMedicationsOverride = reader
  }

  search(context: ActorContext, raw: unknown) {
    const inTx = this.owner.inTransaction !== undefined
      ? this.owner.inTransaction()
      : (this.owner.database?.driver.inTransaction ?? false)
    const audit = !inTx
    let result: z.infer<typeof inpatientCatalogSearchSchema>
    let summary: unknown = { validInput: false }
    try {
      ;(this.#assertReadRoleOverride ?? ((ctx, roles) => this.owner.assertReadRole(ctx, roles)))(
        context,
        ['inpatient-doctor'],
      )
      const input = inpatientCatalogSearchInputSchema.parse(raw)
      summary = {
        kind: input.kind,
        source: input.source,
        page: input.page,
        pageSize: input.pageSize,
        hasQuery: Boolean(input.query),
      }
      result = this.#search(context, input)
    } catch (error) {
      if (audit) {
        try {
          this.owner.commands.auditRead(context, 'inpatient.catalog.search', summary, 'failed')
        } catch {
          // 保留原读取拒绝，审计故障不能覆盖其原因。
        }
      }
      throw error
    }
    if (audit) this.owner.commands.auditRead(context, 'inpatient.catalog.search', summary, 'success')
    return result
  }

  #search(context: ActorContext, input: z.infer<typeof inpatientCatalogSearchInputSchema>) {
    if (input.source === 'hospital') {
      const { total, rows } = this.#repository.searchHospitalInpatientCatalog({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        kind: input.kind,
        query: input.query ?? '',
        page: input.page,
        pageSize: input.pageSize,
      })
      return inpatientCatalogSearchSchema.parse({
        kind: input.kind,
        source: input.source,
        page: input.page,
        pageSize: input.pageSize,
        total,
        items: rows.map(row => this.#candidate(context, input.kind, row)),
      })
    }

    const query = {
      page: input.page,
      pageSize: input.pageSize,
      ...(input.query === undefined ? {} : { query: input.query }),
    }
    const reference = input.kind === 'medication'
      ? this.owner.referenceData.searchMedications(context, query)
      : this.owner.referenceData.searchLaboratory(context, query)
    const items = reference.items.map((item) => {
      const rows = this.#repository.findHospitalCatalogRowsByReference({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        kind: input.kind,
        referenceId: item.id,
        referenceSystem: item.system,
        referenceVersion: item.version,
      })
      const display = 'genericName' in item
        ? `${item.genericName} · ${item.strength} · ${item.manufacturer}`
        : item.display
      if (item.status === 'inactive') {
        return { id: item.id, referenceId: item.id, display, status: 'inactive' as const, missingFields: [] }
      }
      if (rows.length !== 1) {
        return {
          id: item.id,
          referenceId: item.id,
          display,
          status: 'incomplete' as const,
          missingFields: rows.length > 1
            ? ['ambiguous-mapping']
            : input.kind === 'medication'
              ? ['hospital-mapping', 'unit', 'price', 'inpatient-scope', 'dose-limit', 'frequency', 'indication', 'billing']
              : ['hospital-mapping', 'laboratory-definition', 'unit', 'price', 'inpatient-scope'],
        }
      }
      return { ...this.#candidate(context, input.kind, rows[0]!), id: item.id, referenceId: item.id, display }
    })

    return inpatientCatalogSearchSchema.parse({
      kind: input.kind,
      source: input.source,
      page: input.page,
      pageSize: input.pageSize,
      releaseId: reference.releaseId,
      total: reference.total,
      items,
    })
  }

  #candidate(context: ActorContext, kind: 'medication' | 'laboratory', row: CatalogSearchRow): InpatientCatalogCandidate {
    const config: unknown = JSON.parse(row.config_json)
    const laboratory = kind === 'laboratory' ? inpatientLaboratoryConfiguration(config) : undefined
    const missingFields = laboratory?.missingFields ?? inpatientMedicationMissingFields(config, row.price_fen)
    const status = row.active !== 1 ? 'inactive' : missingFields.length > 0 ? 'incomplete' : 'available'
    const base = { id: row.id, display: row.name_zh, status, missingFields } as const
    if (status !== 'available') return base
    return {
      ...base,
      catalogItemId: row.id,
      catalogVersion: row.version,
      ...(kind === 'medication'
        ? {
            medication: (
              this.#ordersMedicationsOverride
              ?? ((ctx, ids) => this.owner.orders.medications(ctx, ids))
            )(context, [row.id])[0]!,
          }
        : { laboratory: { indicationCodes: laboratory!.service!.allowedIndicationCodes, priceFen: laboratory!.priceFen! } }),
    }
  }
}
