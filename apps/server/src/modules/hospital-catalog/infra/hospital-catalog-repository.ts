import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const catalogRowSchema = z.object({
  id: z.string(),
  name_zh: z.string(),
  version: z.number().int().positive(),
  active: z.number(),
  price_fen: z.number().int().nonnegative(),
  config_json: z.string(),
})

export type CatalogSearchRow = z.infer<typeof catalogRowSchema>

export interface DiagnosisCatalogSeedEntry {
  readonly itemId: string
  readonly codeSystem: string
  readonly code: string
  readonly nameZh: string
  readonly nameEn: string
}

export function toDiagnosisCatalogSeedEntry(diagnosis: {
  readonly id: string
  readonly codeSystem: string
  readonly code: string
  readonly name: string
}): DiagnosisCatalogSeedEntry {
  return {
    itemId: diagnosis.id,
    codeSystem: diagnosis.codeSystem,
    code: diagnosis.code,
    nameZh: diagnosis.name,
    nameEn: diagnosis.name,
  }
}

const inpatientLabPriceRowSchema = z.object({
  availableScopesJson: z.string(),
  code: z.string(),
  epoch: z.string(),
  id: z.string(),
  nameZh: z.string(),
  priceFen: z.number().int().nonnegative(),
  service_id: z.string(),
  system: z.string(),
  version: z.string(),
  workspace_id: z.string(),
})

export type InpatientLabPriceRow = z.infer<typeof inpatientLabPriceRowSchema>

const specimenContainerRowSchema = z.object({
  code: z.string(),
  epoch: z.string(),
  service_id: z.string(),
  specimenCode: z.string().nullable(),
  specimenDisplay: z.string().nullable(),
  workspace_id: z.string(),
})

export type SpecimenContainerRow = z.infer<typeof specimenContainerRowSchema>

const insuranceCoverageRowSchema = z.object({
  code: z.string(),
  epoch: z.string(),
  service_id: z.string(),
  workspace_id: z.string(),
})

export type InsuranceCoverageRow = z.infer<typeof insuranceCoverageRowSchema>

const outpatientLabPriceRowSchema = z.object({
  code: z.string(),
  epoch: z.string(),
  id: z.string(),
  priceFen: z.number().int().nonnegative(),
  service_id: z.string(),
  system: z.string(),
  version: z.number().int().positive(),
  versionStr: z.string(),
  workspace_id: z.string(),
})

export type OutpatientLabPriceRow = z.infer<typeof outpatientLabPriceRowSchema>

/**
 * Infrastructure SQLite repository for `hospital-catalog`-owned tables ONLY:
 * `hospital_service_catalog`, `outpatient_catalog`, `diagnosis_catalog`,
 * `inpatient_ward`, `inpatient_bed`, `inpatient_surgery_catalog`,
 * `inpatient_surgery_material`, `laboratory_service_publication_*`.
 */
export class HospitalCatalogRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  listLabServicesMissingInpatientBilling(workspaceId: string, epoch: string): InpatientLabPriceRow[] {
    return z.array(inpatientLabPriceRowSchema).parse(this.#database.driver.prepare(`
      SELECT workspace_id, epoch, service_id,
        json_extract(config_json, '$.availableScopes') AS availableScopesJson,
        json_extract(config_json, '$.laboratoryService.id') AS id,
        json_extract(config_json, '$.laboratoryService.nameZh') AS nameZh,
        json_extract(config_json, '$.laboratoryService.priceFen') AS priceFen,
        json_extract(config_json, '$.laboratoryService.referenceConcept.system') AS system,
        json_extract(config_json, '$.laboratoryService.referenceConcept.version') AS version,
        json_extract(config_json, '$.laboratoryService.referenceConcept.code') AS code
      FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ? AND active = 1
        AND json_type(config_json, '$.laboratoryService') = 'object'
        AND json_type(config_json, '$.inpatientInvestigationBilling') IS NULL
    `).all(workspaceId, epoch))
  }

  updateLabInpatientBillingBatch(
    updates: ReadonlyArray<{
      readonly workspaceId: string
      readonly epoch: string
      readonly serviceId: string
      readonly billingJson: string
      readonly scopesJson: string
    }>,
  ): void {
    if (updates.length === 0) return
    const stmt = this.#database.driver.prepare(`
      UPDATE hospital_service_catalog
      SET config_json = json_set(config_json, '$.inpatientInvestigationBilling', json(?), '$.availableScopes', json(?))
      WHERE workspace_id = ? AND epoch = ? AND service_id = ?
    `)
    this.#database.driver.transaction(() => {
      for (const item of updates) {
        stmt.run(item.billingJson, item.scopesJson, item.workspaceId, item.epoch, item.serviceId)
      }
    })()
  }

  listActiveLoincLabServices(workspaceId: string, epoch: string): Array<{ id: string; version: number }> {
    return z.array(z.object({ id: z.string(), version: z.number().int() })).parse(this.#database.driver.prepare(`
      SELECT service_id AS id, version FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ? AND active = 1
        AND json_extract(config_json, '$.laboratoryService.referenceConcept.system') = 'http://loinc.org'
    `).all(workspaceId, epoch))
  }

  listInstalledDefaultLabServices(
    workspaceId: string,
    epoch: string,
    referenceReleaseId: string,
    policyVersion: string,
  ): Array<{ configJson: string | null; conceptId: string }> {
    return z.array(z.object({ configJson: z.string().nullable(), conceptId: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT CASE
            WHEN json_extract(config_json, '$.laboratoryService.referenceConcept.id') = 'laboratory-panel-cn:2026-09-01:CN-LAB-CARDIAC'
              THEN config_json
            ELSE NULL
          END AS configJson,
          json_extract(config_json, '$.laboratoryService.referenceConcept.id') AS conceptId
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
          AND json_extract(config_json, '$.laboratoryService.referenceReleaseId') = ?
          AND json_extract(config_json, '$.laboratoryService.publicationPolicyVersion') = ?
      `).all(workspaceId, epoch, referenceReleaseId, policyVersion),
    )
  }

  deactivateHospitalServiceVersion(
    workspaceId: string,
    epoch: string,
    serviceId: string,
    version: number,
  ): void {
    this.#database.driver.prepare(`
      UPDATE hospital_service_catalog SET active = 0, version = version + 1,
        config_json = json_set(config_json, '$.laboratoryService.version', version + 1)
      WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND version = ?
    `).run(workspaceId, epoch, serviceId, version)
  }

  listLabServicesMissingSpecimenContainer(workspaceId: string, epoch: string): SpecimenContainerRow[] {
    return z.array(specimenContainerRowSchema).parse(this.#database.driver.prepare(`
      SELECT workspace_id, epoch, service_id,
        json_extract(config_json, '$.laboratoryService.referenceConcept.code') AS code,
        json_extract(config_json, '$.laboratoryService.specimen.code') AS specimenCode,
        json_extract(config_json, '$.laboratoryService.specimen.display') AS specimenDisplay
      FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ? AND active = 1
        AND json_type(config_json, '$.laboratoryService') = 'object'
        AND json_type(config_json, '$.laboratoryService.specimenContainer') IS NULL
    `).all(workspaceId, epoch))
  }

  updateLabSpecimenContainersBatch(
    updates: ReadonlyArray<{
      readonly workspaceId: string
      readonly epoch: string
      readonly serviceId: string
      readonly containerJson: string
    }>,
  ): void {
    if (updates.length === 0) return
    const stmt = this.#database.driver.prepare(`
      UPDATE hospital_service_catalog
      SET config_json = json_set(config_json, '$.laboratoryService.specimenContainer', json(?))
      WHERE workspace_id = ? AND epoch = ? AND service_id = ?
    `)
    this.#database.driver.transaction(() => {
      for (const item of updates) {
        stmt.run(item.containerJson, item.workspaceId, item.epoch, item.serviceId)
      }
    })()
  }

  listLabServicesMissingInsuranceCoverage(workspaceId: string, epoch: string): InsuranceCoverageRow[] {
    return z.array(insuranceCoverageRowSchema).parse(this.#database.driver.prepare(`
      SELECT workspace_id, epoch, service_id,
        json_extract(config_json, '$.laboratoryService.referenceConcept.code') AS code
      FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ? AND active = 1
        AND json_type(config_json, '$.laboratoryService') = 'object'
        AND json_type(config_json, '$.laboratoryService.insuranceCoverage') IS NULL
        AND json_type(config_json, '$.insuranceCoverage') IS NULL
    `).all(workspaceId, epoch))
  }

  updateLabInsuranceCoverageBatch(
    updates: ReadonlyArray<{
      readonly workspaceId: string
      readonly epoch: string
      readonly serviceId: string
      readonly coverageJson: string
    }>,
  ): void {
    if (updates.length === 0) return
    const stmt = this.#database.driver.prepare(`
      UPDATE hospital_service_catalog
      SET config_json = json_set(config_json, '$.laboratoryService.insuranceCoverage', json(?), '$.insuranceCoverage', json(?))
      WHERE workspace_id = ? AND epoch = ? AND service_id = ?
    `)
    this.#database.driver.transaction(() => {
      for (const item of updates) {
        stmt.run(item.coverageJson, item.coverageJson, item.workspaceId, item.epoch, item.serviceId)
      }
    })()
  }

  listLabServicesMissingOutpatientBilling(workspaceId: string, epoch: string): OutpatientLabPriceRow[] {
    return z.array(outpatientLabPriceRowSchema).parse(this.#database.driver.prepare(`
      SELECT workspace_id, epoch, service_id,
        json_extract(config_json, '$.laboratoryService.id') AS id,
        json_extract(config_json, '$.laboratoryService.version') AS version,
        json_extract(config_json, '$.laboratoryService.priceFen') AS priceFen,
        json_extract(config_json, '$.laboratoryService.referenceConcept.system') AS system,
        json_extract(config_json, '$.laboratoryService.referenceConcept.version') AS versionStr,
        json_extract(config_json, '$.laboratoryService.referenceConcept.code') AS code
      FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ? AND active = 1
        AND json_type(config_json, '$.laboratoryService') = 'object'
        AND json_type(config_json, '$.laboratoryService.outpatientBilling') IS NULL
    `).all(workspaceId, epoch))
  }

  updateLabOutpatientBillingBatch(
    updates: ReadonlyArray<{
      readonly workspaceId: string
      readonly epoch: string
      readonly serviceId: string
      readonly billingJson: string
    }>,
  ): void {
    if (updates.length === 0) return
    const stmt = this.#database.driver.prepare(`
      UPDATE hospital_service_catalog
      SET config_json = json_set(config_json, '$.laboratoryService.outpatientBilling', json(?))
      WHERE workspace_id = ? AND epoch = ? AND service_id = ?
    `)
    this.#database.driver.transaction(() => {
      for (const item of updates) {
        stmt.run(item.billingJson, item.workspaceId, item.epoch, item.serviceId)
      }
    })()
  }

  getHospitalServiceVersion(workspaceId: string, epoch: string, serviceId: string): number | undefined {
    const row = z.object({ version: z.number().int().positive() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT version FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
      `).get(workspaceId, epoch, serviceId),
    )
    return row?.version
  }

  insertHospitalService(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly serviceId: string
    readonly code: string
    readonly nameZh: string
    readonly nameEn: string
    readonly version: number
    readonly configJson: string
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO hospital_service_catalog (
        workspace_id, epoch, service_id, code, name_zh, name_en,
        version, active, config_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      input.workspaceId,
      input.epoch,
      input.serviceId,
      input.code,
      input.nameZh,
      input.nameEn,
      input.version,
      input.configJson,
    )
  }

  updateHospitalServiceOptimistic(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly serviceId: string
    readonly code: string
    readonly nameZh: string
    readonly nameEn: string
    readonly nextVersion: number
    readonly expectedVersion: number
    readonly configJson: string
  }): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE hospital_service_catalog
      SET code = ?, name_zh = ?, name_en = ?, version = ?, active = 1, config_json = ?
      WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND version = ?
    `).run(
      input.code,
      input.nameZh,
      input.nameEn,
      input.nextVersion,
      input.configJson,
      input.workspaceId,
      input.epoch,
      input.serviceId,
      input.expectedVersion,
    )
    return result.changes === 1
  }

  listPublishedLabServicesByConceptIds(
    workspaceId: string,
    epoch: string,
    conceptIds: readonly string[],
  ): Array<{ service_id: string; config_json: string }> {
    if (conceptIds.length === 0) return []
    return z.array(z.object({
      config_json: z.string(),
      service_id: z.string(),
    }).strict()).parse(this.#database.driver.prepare(`
      SELECT service_id, config_json
      FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ? AND active = 1
        AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
        AND json_extract(config_json, '$.laboratoryService.referenceConcept.id')
          IN (${conceptIds.map(() => '?').join(', ')})
    `).all(workspaceId, epoch, ...conceptIds))
  }

  searchHospitalInpatientCatalog(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly kind: 'medication' | 'laboratory'
    readonly query: string
    readonly page: number
    readonly pageSize: number
  }): { readonly total: number; readonly rows: CatalogSearchRow[] } {
    if (input.kind === 'medication') {
      const where = `workspace_id = ? AND epoch = ? AND kind = 'medication'
        AND NOT (json_array_length(config_json, '$.availableScopes') = 1 AND json_extract(config_json, '$.availableScopes[0]') = 'surgical-base')
        AND (instr(lower(name_zh), lower(?)) > 0 OR instr(lower(code), lower(?)) > 0)`
      const params = [input.workspaceId, input.epoch, input.query, input.query]
      const total = z.object({ total: z.number().int().nonnegative() }).parse(
        this.#database.driver.prepare(`SELECT COUNT(*) AS total FROM outpatient_catalog WHERE ${where}`).get(...params),
      ).total
      const rows = z.array(catalogRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT item_id AS id, name_zh, version, active, price_fen, config_json
          FROM outpatient_catalog
          WHERE ${where}
          ORDER BY name_zh, item_id
          LIMIT ? OFFSET ?
        `).all(...params, input.pageSize, (input.page - 1) * input.pageSize),
      )
      return { total, rows }
    }

    const where = `workspace_id = ? AND epoch = ?
      AND (json_type(config_json, '$.laboratoryService') = 'object' OR json_array_length(config_json, '$.requestCatalogItemIds') > 0)
      AND (instr(lower(name_zh), lower(?)) > 0 OR instr(lower(service_id), lower(?)) > 0)`
    const params = [input.workspaceId, input.epoch, input.query, input.query]
    const total = z.object({ total: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`SELECT COUNT(*) AS total FROM hospital_service_catalog WHERE ${where}`).get(...params),
    ).total
    const rows = z.array(catalogRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT service_id AS id, name_zh, version, active, 0 AS price_fen, config_json
        FROM hospital_service_catalog
        WHERE ${where}
        ORDER BY name_zh, service_id
        LIMIT ? OFFSET ?
      `).all(...params, input.pageSize, (input.page - 1) * input.pageSize),
    )
    return { total, rows }
  }

  findHospitalCatalogRowsByReference(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly kind: 'medication' | 'laboratory'
    readonly referenceId: string
    readonly referenceSystem: string
    readonly referenceVersion: string
  }): CatalogSearchRow[] {
    if (input.kind === 'medication') {
      return z.array(catalogRowSchema).parse(this.#database.driver.prepare(`
        SELECT item_id AS id, name_zh, version, active, price_fen, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ?
          AND kind = 'medication'
          AND NOT (json_array_length(config_json, '$.availableScopes') = 1 AND json_extract(config_json, '$.availableScopes[0]') = 'surgical-base')
          AND json_extract(config_json, '$.product.id') = ?
          AND json_extract(config_json, '$.product.system') = ?
          AND json_extract(config_json, '$.product.version') = ?
        ORDER BY item_id
        LIMIT 2
      `).all(
        input.workspaceId,
        input.epoch,
        input.referenceId,
        input.referenceSystem,
        input.referenceVersion,
      ))
    }

    return z.array(catalogRowSchema).parse(this.#database.driver.prepare(`
      SELECT service_id AS id, name_zh, version, active, 0 AS price_fen, config_json
      FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ?
        AND json_extract(config_json, '$.laboratoryService.referenceConcept.id') = ?
        AND json_extract(config_json, '$.laboratoryService.referenceConcept.system') = ?
        AND json_extract(config_json, '$.laboratoryService.referenceConcept.version') = ?
      ORDER BY service_id
      LIMIT 2
    `).all(
      input.workspaceId,
      input.epoch,
      input.referenceId,
      input.referenceSystem,
      input.referenceVersion,
    ))
  }

  ensureBaselineHospitalService(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly serviceId: string
    readonly code: string
    readonly nameZh: string
    readonly nameEn: string
    readonly version: number
    readonly initialConfigJson: string
    readonly serviceConfigKey: 'examinationService' | 'imagingService' | 'pathologyService'
    readonly outpatientBillingJson?: string | undefined
    readonly insuranceCoverageJson?: string | undefined
    readonly topLevelInsuranceCoverageJson?: string | undefined
    readonly inpatientInvestigationBillingJson?: string | undefined
    readonly inpatientInvestigationBillingCoverageJson?: string | undefined
  }): void {
    this.#database.driver.prepare(`
      INSERT OR IGNORE INTO hospital_service_catalog (
        workspace_id, epoch, service_id, code, name_zh, name_en, version, active, config_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      input.workspaceId,
      input.epoch,
      input.serviceId,
      input.code,
      input.nameZh,
      input.nameEn,
      input.version,
      input.initialConfigJson,
    )
    if (input.outpatientBillingJson !== undefined) {
      this.#database.driver.prepare(`
        UPDATE hospital_service_catalog
        SET config_json = json_set(config_json, '$.${input.serviceConfigKey}.outpatientBilling', json(?))
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
          AND json_type(config_json, '$.${input.serviceConfigKey}.outpatientBilling') IS NULL
      `).run(input.outpatientBillingJson, input.workspaceId, input.epoch, input.serviceId)
    }
    if (input.insuranceCoverageJson !== undefined && input.topLevelInsuranceCoverageJson !== undefined) {
      this.#database.driver.prepare(`
        UPDATE hospital_service_catalog
        SET config_json = json_set(
          config_json,
          '$.${input.serviceConfigKey}.insuranceCoverage', json(?),
          '$.insuranceCoverage', json(?)
        )
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
          AND json_type(config_json, '$.${input.serviceConfigKey}.insuranceCoverage') IS NULL
      `).run(
        input.insuranceCoverageJson,
        input.topLevelInsuranceCoverageJson,
        input.workspaceId,
        input.epoch,
        input.serviceId,
      )
    } else if (input.insuranceCoverageJson !== undefined) {
      this.#database.driver.prepare(`
        UPDATE hospital_service_catalog
        SET config_json = json_set(config_json, '$.${input.serviceConfigKey}.insuranceCoverage', json(?))
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
          AND json_type(config_json, '$.${input.serviceConfigKey}.insuranceCoverage') IS NULL
      `).run(input.insuranceCoverageJson, input.workspaceId, input.epoch, input.serviceId)
    }
    if (input.inpatientInvestigationBillingJson !== undefined) {
      this.#database.driver.prepare(`
        UPDATE hospital_service_catalog
        SET config_json = json_set(config_json, '$.inpatientInvestigationBilling', json(?))
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
          AND json_type(config_json, '$.inpatientInvestigationBilling') IS NULL
      `).run(input.inpatientInvestigationBillingJson, input.workspaceId, input.epoch, input.serviceId)
    }
    if (input.inpatientInvestigationBillingCoverageJson !== undefined) {
      this.#database.driver.prepare(`
        UPDATE hospital_service_catalog
        SET config_json = json_set(config_json, '$.inpatientInvestigationBilling.insuranceCoverage', json(?))
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
          AND json_type(config_json, '$.inpatientInvestigationBilling') = 'object'
          AND json_type(config_json, '$.inpatientInvestigationBilling.insuranceCoverage') IS NULL
      `).run(input.inpatientInvestigationBillingCoverageJson, input.workspaceId, input.epoch, input.serviceId)
    }
  }

  listActiveServicesByConfigKey(
    workspaceId: string,
    epoch: string,
    configKey: 'examinationService' | 'imagingService' | 'pathologyService',
  ): Array<{ config_json: string }> {
    return z.array(z.object({ config_json: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT config_json FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_type(config_json, '$.${configKey}') = 'object'
        ORDER BY service_id
      `).all(workspaceId, epoch),
    )
  }

  findActiveServiceByConfigKey(
    workspaceId: string,
    epoch: string,
    serviceId: string,
    configKey: 'examinationService' | 'imagingService' | 'pathologyService',
  ): { config_json: string } | undefined {
    return z.object({ config_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT config_json FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND active = 1
          AND json_type(config_json, '$.${configKey}') = 'object'
      `).get(workspaceId, epoch, serviceId),
    )
  }

  searchDoctorOrderableLaboratoryServices(
    workspaceId: string,
    epoch: string,
    input: { readonly page: number; readonly pageSize: number; readonly query?: string | undefined },
  ): { readonly total: number; readonly rows: Array<{ config_json: string }> } {
    const terms = input.query?.trim().split(/\s+/).filter(Boolean) ?? []
    const bindings = [workspaceId, epoch, ...terms.flatMap(term => [term, term, term])]
    const searchCondition = terms.map(() => `AND (
      instr(lower(code), lower(?)) > 0
      OR instr(lower(name_zh), lower(?)) > 0
      OR instr(lower(name_en), lower(?)) > 0
    )`).join(' ')
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
          ${searchCondition}
      `).get(...bindings),
    ).count
    const rows = z.array(z.object({ config_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
          ${searchCondition}
        ORDER BY name_zh, code, service_id
        LIMIT ? OFFSET ?
      `).all(...bindings, input.pageSize, (input.page - 1) * input.pageSize),
    )
    return { total, rows }
  }

  findDoctorOrderableLaboratoryService(
    workspaceId: string,
    epoch: string,
    serviceId: string,
  ): {
    code: string
    config_json: string
    name_en: string
    name_zh: string
    service_id: string
    version: number
  } | undefined {
    return z.object({
      code: z.string(),
      config_json: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      service_id: z.string(),
      version: z.number().int().positive(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT service_id, code, name_zh, name_en, version, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND active = 1
          AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
      `).get(workspaceId, epoch, serviceId),
    )
  }

  listActiveHospitalServices(
    workspaceId: string,
    epoch: string,
  ): Array<{ service_id: string; version: number; config_json: string }> {
    return z.array(z.object({
      service_id: z.string(),
      version: z.number(),
      config_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT service_id, version, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
        ORDER BY name_zh, service_id
      `).all(workspaceId, epoch),
    )
  }

  findHospitalServiceConfig(
    workspaceId: string,
    epoch: string,
    serviceId: string,
  ): { config_json: string } | undefined {
    return z.object({ config_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
      `).get(workspaceId, epoch, serviceId),
    )
  }

  findActiveOutpatientLaboratoryCatalogItem(
    workspaceId: string,
    epoch: string,
    itemId: string,
  ): {
    code: string
    config_json?: string | undefined
    item_id: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  } | undefined {
    const row = z.object({
      item_id: z.string(),
      code: z.string(),
      name_zh: z.string(),
      name_en: z.string(),
      price_fen: z.number().int().nonnegative(),
      version: z.number().int().positive(),
      config_json: z.string().nullable().optional(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, name_en, price_fen, version, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ?
          AND kind = 'laboratory' AND active = 1
      `).get(workspaceId, epoch, itemId),
    )
    if (row === undefined) return undefined
    return {
      code: row.code,
      ...(row.config_json === null || row.config_json === undefined ? {} : { config_json: row.config_json }),
      item_id: row.item_id,
      name_en: row.name_en,
      name_zh: row.name_zh,
      price_fen: row.price_fen,
      version: row.version,
    }
  }

  findOutpatientLaboratoryCatalogItemIdByName(
    workspaceId: string,
    epoch: string,
    name: string,
  ): string | undefined {
    return z.object({ item_id: z.string().min(1) }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'laboratory'
          AND (name_zh = ? OR name_en = ?)
        ORDER BY item_id
        LIMIT 1
      `).get(workspaceId, epoch, name, name),
    )?.item_id
  }

  listActiveOutpatientMedications(
    workspaceId: string,
    epoch: string,
    ids?: readonly string[],
  ): Array<{
    code: string
    config_json: string
    item_id: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  }> {
    if (ids !== undefined && ids.length === 0) return []
    const idClause = ids === undefined ? '' : `AND item_id IN (${ids.map(() => '?').join(',')})`
    return z.array(z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      price_fen: z.number(),
      version: z.number(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, name_en, price_fen, version, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication' AND active = 1 ${idClause}
        ORDER BY item_id
      `).all(workspaceId, epoch, ...(ids ?? [])),
    )
  }

  listOutpatientMedicationsByIds(
    workspaceId: string,
    epoch: string,
    ids: readonly string[],
  ): Array<{
    code: string
    config_json: string
    item_id: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  }> {
    if (ids.length === 0) return []
    return z.array(z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      price_fen: z.number(),
      version: z.number(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, name_en, price_fen, version, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
          AND item_id IN (${ids.map(() => '?').join(',')})
      `).all(workspaceId, epoch, ...ids),
    )
  }

  listOutpatientMedicationConfigJsons(
    workspaceId: string,
    epoch: string,
    options: { readonly activeOnly?: boolean } = {},
  ): Array<{ config_json: string }> {
    const activeClause = options.activeOnly === true ? 'AND active = 1' : ''
    return z.array(z.object({ config_json: z.string().min(1) })).parse(
      this.#database.driver.prepare(`
        SELECT config_json FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication' ${activeClause}
      `).all(workspaceId, epoch),
    )
  }

  findOutpatientMedicationItem(
    workspaceId: string,
    epoch: string,
    itemId: string,
    options: { readonly activeOnly?: boolean } = {},
  ): {
    code: string
    config_json: string
    item_id: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  } | undefined {
    const activeClause = options.activeOnly === true ? 'AND active = 1' : ''
    return z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      price_fen: z.number(),
      version: z.number(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, name_en, price_fen, version, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND kind = 'medication' ${activeClause}
      `).get(workspaceId, epoch, itemId),
    )
  }

  findOutpatientCatalogItemById(
    workspaceId: string,
    epoch: string,
    itemId: string,
  ): {
    code: string
    config_json: string
    item_id: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  } | undefined {
    return z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      price_fen: z.number(),
      version: z.number(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, name_en, price_fen, version, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ?
      `).get(workspaceId, epoch, itemId),
    )
  }

  listOutpatientCatalogItemIdsByCode(
    workspaceId: string,
    epoch: string,
    code: string,
  ): string[] {
    return z.array(z.object({ item_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT item_id FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND code = ?
      `).all(workspaceId, epoch, code),
    ).map(row => row.item_id)
  }

  findPreferredOutpatientMedication(
    workspaceId: string,
    epoch: string,
    primaryItemId: string,
    fallbackItemId: string,
  ): {
    code: string
    config_json: string
    item_id: string
    name_zh: string
    version: number
  } | undefined {
    return z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      name_zh: z.string(),
      version: z.number().int().positive(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, version, config_json FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication' AND active = 1 AND item_id IN (?, ?)
        ORDER BY CASE item_id WHEN ? THEN 0 ELSE 1 END LIMIT 1
      `).get(workspaceId, epoch, primaryItemId, fallbackItemId, primaryItemId),
    )
  }

  listActiveDiagnoses(
    workspaceId: string,
    epoch: string,
  ): Array<{
    code: string
    code_system: string
    item_id: string
    name_zh: string
    version: number
  }> {
    return z.array(z.object({
      item_id: z.string(),
      code_system: z.string(),
      code: z.string(),
      name_zh: z.string(),
      version: z.number(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, code_system, code, name_zh, version
        FROM diagnosis_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
        ORDER BY item_id
      `).all(workspaceId, epoch),
    )
  }

  listActiveInpatientExecutionServices(
    workspaceId: string,
    epoch: string,
  ): Array<{
    config_json: string
    name_zh: string
    service_id: string
    version: number
  }> {
    return z.array(z.object({
      service_id: z.string(),
      name_zh: z.string(),
      version: z.number(),
      config_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT service_id, name_zh, version, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_extract(config_json, '$.inpatientBillingTrigger') = 'execution'
      `).all(workspaceId, epoch),
    )
  }

  findHospitalServiceConfigJson(
    workspaceId: string,
    epoch: string,
    serviceId: string,
  ): string | undefined {
    return z.object({ config_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT config_json FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
      `).get(workspaceId, epoch, serviceId),
    )?.config_json
  }

  findHospitalServiceCodeAndConfig(
    workspaceId: string,
    epoch: string,
    serviceId: string,
  ): { code: string; config_json: string } | undefined {
    return z.object({ code: z.string(), config_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT code, config_json FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ?
      `).get(workspaceId, epoch, serviceId),
    )
  }

  findActiveExaminationServiceIdByExamCode(
    workspaceId: string,
    epoch: string,
    examCode: string,
  ): string | undefined {
    return z.object({ service_id: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT service_id FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_extract(config_json, '$.examinationService.examCode') = ?
        ORDER BY service_id LIMIT 1
      `).get(workspaceId, epoch, examCode),
    )?.service_id
  }

  listDoctorOrderableLaboratoryServicesByReferenceCode(
    workspaceId: string,
    epoch: string,
    referenceSystem: string,
    referenceCode: string,
  ): Array<{
    config_json: string
    name_zh: string
    service_id: string
  }> {
    return z.array(z.object({
      config_json: z.string(),
      name_zh: z.string(),
      service_id: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT service_id, name_zh, config_json FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
          AND json_extract(config_json, '$.laboratoryService.referenceConcept.system') = ?
          AND json_extract(config_json, '$.laboratoryService.referenceConcept.code') = ?
        ORDER BY version DESC, service_id
      `).all(workspaceId, epoch, referenceSystem, referenceCode),
    )
  }

  findActiveOutpatientCatalogItem(
    workspaceId: string,
    epoch: string,
    itemId: string,
    kind: string,
  ): {
    code: string
    config_json?: string | undefined
    item_id: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  } | undefined {
    const row = z.object({
      code: z.string(),
      config_json: z.string().nullable().optional(),
      item_id: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      price_fen: z.number(),
      version: z.number(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT code, item_id, name_zh, name_en, price_fen, version, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND kind = ? AND active = 1
      `).get(workspaceId, epoch, itemId, kind),
    )
    if (row === undefined) return undefined
    return {
      code: row.code,
      ...(row.config_json === null || row.config_json === undefined ? {} : { config_json: row.config_json }),
      item_id: row.item_id,
      name_en: row.name_en,
      name_zh: row.name_zh,
      price_fen: row.price_fen,
      version: row.version,
    }
  }

  hasDepartmentCode(workspaceId: string, epoch: string, code: string): boolean {
    return this.#database.driver.prepare("SELECT 1 FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND kind = 'department' AND code = ?").get(workspaceId, epoch, code) !== undefined
  }

  findOutpatientDepartmentCode(
    workspaceId: string,
    epoch: string,
    departmentId: string,
  ): string | undefined {
    return z.object({ code: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT code FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND kind = 'department'
      `).get(workspaceId, epoch, departmentId),
    )?.code
  }

  listActiveRegistrationCatalogItems(
    workspaceId: string,
    epoch: string,
  ): Array<{
    item_id: string
    name_zh: string
    name_en: string
    price_fen: number
    version: number
    kind: string
  }> {
    return z.array(z.object({
      item_id: z.string(),
      name_zh: z.string(),
      name_en: z.string(),
      price_fen: z.number(),
      version: z.number(),
      kind: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, name_zh, name_en, price_fen, version, kind
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ?
          AND kind IN ('department', 'visit-type') AND active = 1
          AND (
            kind <> 'department'
            OR coalesce(json_extract(config_json, '$.registrationAvailable'), 1) = 1
          )
        ORDER BY kind, item_id
      `).all(workspaceId, epoch),
    )
  }

  listOutpatientCatalogItemsByKindAndIds(
    workspaceId: string,
    epoch: string,
    kind: 'department' | 'visit-type',
    ids: readonly string[],
  ): Map<string, { item_id: string; name_en: string; name_zh: string }> {
    const map = new Map<string, { item_id: string; name_en: string; name_zh: string }>()
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return map
    const rows = z.array(z.object({
      item_id: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, name_zh, name_en
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = ?
          AND item_id IN (${uniqueIds.map(() => '?').join(', ')})
      `).all(workspaceId, epoch, kind, ...uniqueIds),
    )
    for (const row of rows) map.set(row.item_id, row)
    return map
  }

  listActiveOutpatientCatalogItemsByKindAndIds(
    workspaceId: string,
    epoch: string,
    kind: 'department' | 'laboratory' | 'medication' | 'visit-type',
    ids: readonly string[],
  ): Map<string, {
    code: string
    config_json?: string | undefined
    item_id: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  }> {
    const map = new Map<string, {
      code: string
      config_json?: string | undefined
      item_id: string
      name_en: string
      name_zh: string
      price_fen: number
      version: number
    }>()
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return map
    const chunkSize = 500
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize)
      const rows = z.array(z.object({
        code: z.string(),
        config_json: z.string().nullable().optional(),
        item_id: z.string(),
        name_en: z.string(),
        name_zh: z.string(),
        price_fen: z.number(),
        version: z.number(),
      })).parse(
        this.#database.driver.prepare(`
          SELECT code, item_id, name_zh, name_en, price_fen, version, config_json
          FROM outpatient_catalog
          WHERE workspace_id = ? AND epoch = ? AND kind = ? AND active = 1
            AND item_id IN (${chunk.map(() => '?').join(', ')})
        `).all(workspaceId, epoch, kind, ...chunk),
      )
      for (const row of rows) {
        map.set(row.item_id, {
          code: row.code,
          ...(row.config_json === null || row.config_json === undefined ? {} : { config_json: row.config_json }),
          item_id: row.item_id,
          name_en: row.name_en,
          name_zh: row.name_zh,
          price_fen: row.price_fen,
          version: row.version,
        })
      }
    }
    return map
  }

  listActiveClinicalCatalogItems(
    workspaceId: string,
    epoch: string,
  ): Array<{
    code: string
    config_json: string
    item_id: string
    kind: 'laboratory' | 'medication'
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  }> {
    return z.array(z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      kind: z.enum(['laboratory', 'medication']),
      name_en: z.string(),
      name_zh: z.string(),
      price_fen: z.number(),
      version: z.number(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT code, item_id, name_zh, name_en, price_fen, version, kind, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ?
          AND kind IN ('laboratory', 'medication') AND active = 1
        ORDER BY kind, item_id
      `).all(workspaceId, epoch),
    )
  }

  listActiveDiagnosesFull(
    workspaceId: string,
    epoch: string,
  ): Array<{
    code: string
    code_system: string
    item_id: string
    name_en: string
    name_zh: string
    version: number
  }> {
    return z.array(z.object({
      code: z.string().min(1),
      code_system: z.string().url(),
      item_id: z.string().min(1),
      name_en: z.string().min(1),
      name_zh: z.string().min(1),
      version: z.number().int().positive(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, code_system, code, name_zh, name_en, version
        FROM diagnosis_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
        ORDER BY item_id
      `).all(workspaceId, epoch),
    )
  }

  findActiveDiagnosisById(
    workspaceId: string,
    epoch: string,
    itemId: string,
  ): {
    code: string
    code_system: string
    item_id: string
    name_en: string
    name_zh: string
    version: number
  } | undefined {
    return z.object({
      code: z.string().min(1),
      code_system: z.string().url(),
      item_id: z.string().min(1),
      name_en: z.string().min(1),
      name_zh: z.string().min(1),
      version: z.number().int().positive(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id, code_system, code, name_zh, name_en, version
        FROM diagnosis_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND active = 1
      `).get(workspaceId, epoch, itemId),
    )
  }

  findDiagnosisByIdAnyStatus(
    workspaceId: string,
    epoch: string,
    itemId: string,
  ): { code: string; code_system: string; item_id: string } | undefined {
    return z.object({
      code: z.string().min(1),
      code_system: z.string().min(1),
      item_id: z.string().min(1),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id, code_system, code
        FROM diagnosis_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ?
      `).get(workspaceId, epoch, itemId),
    )
  }

  findDiagnosisItemIdByCode(
    workspaceId: string,
    epoch: string,
    codeSystem: string,
    code: string,
  ): string | undefined {
    return z.object({ item_id: z.string().min(1) }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id FROM diagnosis_catalog
        WHERE workspace_id = ? AND epoch = ? AND code_system = ? AND code = ?
        ORDER BY item_id
        LIMIT 1
      `).get(workspaceId, epoch, codeSystem, code),
    )?.item_id
  }

  searchGeneralHospitalServices(
    workspaceId: string,
    epoch: string,
    input: { readonly page: number; readonly pageSize: number; readonly query?: string | undefined },
  ): {
    readonly total: number
    readonly rows: Array<{
      code: string
      config_json: string
      name_en: string
      name_zh: string
      service_id: string
      version: number
    }>
  } {
    const query = input.query ?? null
    const bindings = [workspaceId, epoch, query, query, query, query]
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_type(config_json, '$.imagingService') IS NULL
          AND json_type(config_json, '$.pathologyService') IS NULL
          AND json_type(config_json, '$.examinationService') IS NULL
          AND (
            ? IS NULL
            OR instr(lower(code), lower(?)) > 0
            OR instr(lower(name_zh), lower(?)) > 0
            OR instr(lower(name_en), lower(?)) > 0
          )
      `).get(...bindings),
    ).count
    const rows = z.array(z.object({
      code: z.string(),
      config_json: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      service_id: z.string(),
      version: z.number(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT service_id, code, name_zh, name_en, version, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_type(config_json, '$.imagingService') IS NULL
          AND json_type(config_json, '$.pathologyService') IS NULL
          AND json_type(config_json, '$.examinationService') IS NULL
          AND (
            ? IS NULL
            OR instr(lower(code), lower(?)) > 0
            OR instr(lower(name_zh), lower(?)) > 0
            OR instr(lower(name_en), lower(?)) > 0
          )
        ORDER BY service_id
        LIMIT ? OFFSET ?
      `).all(...bindings, input.pageSize, (input.page - 1) * input.pageSize),
    )
    return { total, rows }
  }

  findActiveGeneralHospitalService(
    workspaceId: string,
    epoch: string,
    serviceId: string,
  ): {
    code: string
    config_json: string
    name_zh: string
    service_id: string
  } | undefined {
    return z.object({
      code: z.string(),
      config_json: z.string(),
      name_zh: z.string(),
      service_id: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT service_id, code, name_zh, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND active = 1
          AND json_type(config_json, '$.imagingService') IS NULL
          AND json_type(config_json, '$.pathologyService') IS NULL
          AND json_type(config_json, '$.examinationService') IS NULL
      `).get(workspaceId, epoch, serviceId),
    )
  }

  // ── Inpatient wards, beds, surgery catalog & materials (hospital-catalog-owned) ──

  listInpatientWards(
    workspaceId: string,
    epoch: string,
    filter?: { readonly organizationId?: string | undefined; readonly wardId?: string | undefined },
  ): Array<{ ward_id: string; organization_id: string; name: string }> {
    const scoped = filter?.organizationId !== undefined && filter?.wardId !== undefined
    return z.array(z.object({
      ward_id: z.string(),
      organization_id: z.string(),
      name: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT ward_id, organization_id, name
        FROM inpatient_ward
        WHERE workspace_id = ? AND epoch = ?
        ${scoped ? 'AND organization_id = ? AND ward_id = ?' : ''}
        ORDER BY ward_id
      `).all(workspaceId, epoch, ...(scoped ? [filter.organizationId!, filter.wardId!] : [])),
    )
  }

  findInpatientWard(
    workspaceId: string,
    epoch: string,
    wardId: string,
  ): { ward_id: string; organization_id: string; name: string } | undefined {
    return z.object({
      ward_id: z.string(),
      organization_id: z.string(),
      name: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT ward_id, organization_id, name
        FROM inpatient_ward
        WHERE workspace_id = ? AND epoch = ? AND ward_id = ?
      `).get(workspaceId, epoch, wardId),
    )
  }

  insertInpatientWard(
    workspaceId: string,
    epoch: string,
    input: { readonly wardId: string; readonly organizationId: string; readonly name: string },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_ward (workspace_id, epoch, ward_id, organization_id, name)
      VALUES (?, ?, ?, ?, ?)
    `).run(workspaceId, epoch, input.wardId, input.organizationId, input.name)
  }

  updateInpatientWardNameIfMatches(
    workspaceId: string,
    epoch: string,
    wardId: string,
    oldName: string,
    newName: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_ward SET name = ?
      WHERE workspace_id = ? AND epoch = ? AND ward_id = ? AND name = ?
    `).run(newName, workspaceId, epoch, wardId, oldName)
  }

  listInpatientBeds(
    workspaceId: string,
    epoch: string,
    wardId?: string,
  ): Array<{ bed_id: string; ward_id: string; room_id: string; name: string; daily_price_fen: number }> {
    return z.array(z.object({
      bed_id: z.string(),
      ward_id: z.string(),
      room_id: z.string(),
      name: z.string(),
      daily_price_fen: z.number().int().nonnegative().safe(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT bed_id, ward_id, room_id, name, daily_price_fen
        FROM inpatient_bed
        WHERE workspace_id = ? AND epoch = ?
        ${wardId === undefined ? '' : 'AND ward_id = ?'}
        ORDER BY bed_id
      `).all(workspaceId, epoch, ...(wardId === undefined ? [] : [wardId])),
    )
  }

  findInpatientBed(
    workspaceId: string,
    epoch: string,
    bedId: string,
  ): { bed_id: string; ward_id: string; room_id: string; name: string; daily_price_fen: number } | undefined {
    return z.object({
      bed_id: z.string(),
      ward_id: z.string(),
      room_id: z.string(),
      name: z.string(),
      daily_price_fen: z.number().int().nonnegative().safe(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT bed_id, ward_id, room_id, name, daily_price_fen
        FROM inpatient_bed
        WHERE workspace_id = ? AND epoch = ? AND bed_id = ?
      `).get(workspaceId, epoch, bedId),
    )
  }

  insertInpatientBed(
    workspaceId: string,
    epoch: string,
    input: {
      readonly bedId: string
      readonly wardId: string
      readonly roomId: string
      readonly name: string
      readonly dailyPriceFen: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_bed (workspace_id, epoch, bed_id, ward_id, room_id, name, daily_price_fen)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, epoch, input.bedId, input.wardId, input.roomId, input.name, input.dailyPriceFen)
  }

  listInpatientSurgeryCatalog(
    workspaceId: string,
    epoch: string,
  ): Array<{ item_id: string; kind: 'procedure' | 'material'; version: number; snapshot_json: string }> {
    return z.array(z.object({
      item_id: z.string(),
      kind: z.enum(['procedure', 'material']),
      version: z.number().int().positive(),
      snapshot_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, kind, version, snapshot_json
        FROM inpatient_surgery_catalog
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY item_id
      `).all(workspaceId, epoch),
    )
  }

  hasInpatientSurgeryCatalogItem(
    workspaceId: string,
    epoch: string,
    itemId: string,
    kind: 'procedure' | 'material',
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_surgery_catalog
      WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND kind = ?
    `).get(workspaceId, epoch, itemId, kind) !== undefined
  }

  insertInpatientSurgeryCatalogIfAbsent(
    workspaceId: string,
    epoch: string,
    input: {
      readonly itemId: string
      readonly kind: 'procedure' | 'material'
      readonly version: number
      readonly snapshotJson: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      INSERT INTO inpatient_surgery_catalog (workspace_id, epoch, item_id, kind, version, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, item_id) DO NOTHING
    `).run(workspaceId, epoch, input.itemId, input.kind, input.version, input.snapshotJson)
    return result.changes === 1
  }

  listInpatientSurgeryMaterialsByExecution(
    workspaceId: string,
    epoch: string,
    executionId: string,
  ): Array<{ material_use_id: string; execution_id: string; item_json: string; quantity: number; amount_fen: number }> {
    return z.array(z.object({
      material_use_id: z.string(),
      execution_id: z.string(),
      item_json: z.string(),
      quantity: z.number().int().positive(),
      amount_fen: z.number().int().nonnegative().safe(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT material_use_id, execution_id, item_json, quantity, amount_fen
        FROM inpatient_surgery_material
        WHERE workspace_id = ? AND epoch = ? AND execution_id = ?
        ORDER BY material_use_id
      `).all(workspaceId, epoch, executionId),
    )
  }

  findInpatientSurgeryMaterial(
    workspaceId: string,
    epoch: string,
    executionId: string,
    materialUseId: string,
  ): { material_use_id: string; execution_id: string; item_json: string; quantity: number; amount_fen: number } | undefined {
    return z.object({
      material_use_id: z.string(),
      execution_id: z.string(),
      item_json: z.string(),
      quantity: z.number().int().positive(),
      amount_fen: z.number().int().nonnegative().safe(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT material_use_id, execution_id, item_json, quantity, amount_fen
        FROM inpatient_surgery_material
        WHERE workspace_id = ? AND epoch = ? AND execution_id = ? AND material_use_id = ?
      `).get(workspaceId, epoch, executionId, materialUseId),
    )
  }

  insertInpatientSurgeryMaterial(
    workspaceId: string,
    epoch: string,
    input: {
      readonly materialUseId: string
      readonly executionId: string
      readonly itemJson: string
      readonly quantity: number
      readonly amountFen: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_surgery_material (workspace_id, epoch, material_use_id, execution_id, item_json, quantity, amount_fen)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, epoch, input.materialUseId, input.executionId, input.itemJson, input.quantity, input.amountFen)
  }

  findOutpatientDepartmentNameZh(
    workspaceId: string,
    epoch: string,
    departmentId: string,
  ): string | undefined {
    return z.object({ name_zh: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT name_zh FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND kind = 'department'
      `).get(workspaceId, epoch, departmentId),
    )?.name_zh
  }

  listSurgicalBaseStockMedications(
    workspaceId: string,
    epoch: string,
  ): Array<{
    item_id: string
    code: string
    name_zh: string
    version: number
    active: number
    price_fen: number
    config_json: string
  }> {
    return z.array(z.object({
      item_id: z.string(),
      code: z.string(),
      name_zh: z.string(),
      version: z.number().int().positive(),
      active: z.number(),
      price_fen: z.number().int().nonnegative(),
      config_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, version, active, price_fen, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
          AND json_extract(config_json, '$.surgicalBaseStock') = 1
        ORDER BY item_id
      `).all(workspaceId, epoch),
    )
  }

  listMedicationsByProductRef(
    workspaceId: string,
    epoch: string,
    product: { readonly id: string; readonly system: string; readonly version: string },
  ): Array<{ item_id: string; version: number; active: number; price_fen: number; config_json: string }> {
    return z.array(z.object({
      item_id: z.string(),
      version: z.number(),
      active: z.number(),
      price_fen: z.number(),
      config_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT item_id, version, active, price_fen, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
          AND json_extract(config_json, '$.product.id') = ?
          AND json_extract(config_json, '$.product.system') = ?
          AND json_extract(config_json, '$.product.version') = ?
      `).all(workspaceId, epoch, product.id, product.system, product.version),
    )
  }

  insertOutpatientMedicationIfAbsent(
    workspaceId: string,
    epoch: string,
    input: {
      readonly itemId: string
      readonly code: string
      readonly nameZh: string
      readonly nameEn: string
      readonly priceFen: number
      readonly configJson: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
      ) VALUES (?, ?, ?, 'medication', ?, ?, ?, ?, 1, 1, ?)
      ON CONFLICT(workspace_id, epoch, item_id) DO NOTHING
    `).run(workspaceId, epoch, input.itemId, input.code, input.nameZh, input.nameEn, input.priceFen, input.configJson)
    return result.changes === 1
  }

  updateOutpatientMedicationConfigJson(
    workspaceId: string,
    epoch: string,
    input: {
      readonly itemId: string
      readonly expectedVersion: number
      readonly configJson: string
      readonly incrementVersion: boolean
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_catalog
      SET config_json = ?${input.incrementVersion ? ', version = version + 1' : ''}
      WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND version = ?
    `).run(input.configJson, workspaceId, epoch, input.itemId, input.expectedVersion)
  }

  listMedicationItemIdsMissingPackageInsert(workspaceId: string, epoch: string): string[] {
    return z.array(z.object({ item_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT item_id FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
          AND json_type(config_json, '$.packageInsert') IS NULL
      `).all(workspaceId, epoch),
    ).map(row => row.item_id)
  }

  setMedicationPackageInsertIfMissing(
    workspaceId: string,
    epoch: string,
    itemId: string,
    packageInsertJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_catalog
      SET config_json = json_set(config_json, '$.packageInsert', json(?))
      WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND kind = 'medication'
        AND json_type(config_json, '$.packageInsert') IS NULL
    `).run(packageInsertJson, workspaceId, epoch, itemId)
  }

  setMedicationInpatientDefaultsIfMissing(
    workspaceId: string,
    epoch: string,
    itemId: string,
    unit: string,
    inpatientDosesJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_catalog
      SET config_json = json_set(
        config_json,
        '$.availableScopes', json('["outpatient","inpatient"]'),
        '$.unit', ?,
        '$.inpatientDoses', json(?),
        '$.inpatientBillingTrigger', 'dispense'
      )
      WHERE workspace_id = ? AND epoch = ? AND item_id = ?
        AND json_type(config_json, '$.inpatientDoses') IS NULL
    `).run(unit, inpatientDosesJson, workspaceId, epoch, itemId)
  }

  setMedicationInpatientIndicationsIfMissing(
    workspaceId: string,
    epoch: string,
    itemId: string,
    indicationsJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_catalog
      SET config_json = json_set(config_json, '$.inpatientIndications', json(?))
      WHERE workspace_id = ? AND epoch = ? AND item_id = ?
        AND json_type(config_json, '$.inpatientIndications') IS NULL
    `).run(indicationsJson, workspaceId, epoch, itemId)
  }

  markSurgicalBaseStockMedications(workspaceId: string, epoch: string, itemIds: readonly string[]): void {
    if (itemIds.length === 0) return
    this.#database.driver.prepare(`
      UPDATE outpatient_catalog
      SET config_json = json_set(config_json, '$.surgicalBaseStock', json('true'))
      WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
        AND item_id IN (${itemIds.map(() => '?').join(', ')})
        AND json_type(config_json, '$.surgicalBaseStock') IS NULL
    `).run(workspaceId, epoch, ...itemIds)
  }

  listSurgicalCompletionNursingServices(
    workspaceId: string,
    epoch: string,
  ): Array<{ service_id: string; name_zh: string; version: number; config_json: string }> {
    return z.array(z.object({
      service_id: z.string(),
      name_zh: z.string(),
      version: z.number().int().positive(),
      config_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT service_id, name_zh, version, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
          AND json_extract(config_json, '$.inpatientBillingTrigger') = 'surgery-completion'
        ORDER BY service_id
      `).all(workspaceId, epoch),
    )
  }

  listDoctorOrderableLabsByReferenceConcept(
    workspaceId: string,
    epoch: string,
    coding: { readonly id: string; readonly system: string; readonly version: string },
  ): Array<{ service_id: string; version: number; config_json: string }> {
    return z.array(z.object({
      service_id: z.string(),
      version: z.number(),
      config_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT service_id, version, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ?
          AND json_extract(config_json, '$.laboratoryService.referenceConcept.id') = ?
          AND json_extract(config_json, '$.laboratoryService.referenceConcept.system') = ?
          AND json_extract(config_json, '$.laboratoryService.referenceConcept.version') = ?
          AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
      `).all(workspaceId, epoch, coding.id, coding.system, coding.version),
    )
  }

  insertHospitalServiceIfAbsent(
    workspaceId: string,
    epoch: string,
    input: {
      readonly serviceId: string
      readonly code: string
      readonly nameZh: string
      readonly nameEn: string
      readonly configJson: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      INSERT INTO hospital_service_catalog (
        workspace_id, epoch, service_id, code, name_zh, name_en, version, active, config_json
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)
      ON CONFLICT(workspace_id, epoch, service_id) DO NOTHING
    `).run(workspaceId, epoch, input.serviceId, input.code, input.nameZh, input.nameEn, input.configJson)
    return result.changes === 1
  }

  updateHospitalServiceConfigVersioned(
    workspaceId: string,
    epoch: string,
    serviceId: string,
    expectedVersion: number,
    configJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE hospital_service_catalog
      SET config_json = ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND version = ?
    `).run(configJson, workspaceId, epoch, serviceId, expectedVersion)
  }

  setHospitalServiceInpatientExecutionDefaultsIfMissing(
    workspaceId: string,
    epoch: string,
    serviceId: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE hospital_service_catalog
      SET config_json = json_set(
        config_json,
        '$.availableScopes', json('["outpatient","inpatient"]'),
        '$.inpatientBillingTrigger', 'execution'
      )
      WHERE workspace_id = ? AND epoch = ? AND service_id = ?
        AND json_type(config_json, '$.inpatientBillingTrigger') IS NULL
    `).run(workspaceId, epoch, serviceId)
  }

  copyPublishedInvestigationServicesToEpoch(
    workspaceId: string,
    fromEpoch: string,
    toEpoch: string,
  ): void {
    this.#database.driver.prepare(`
      INSERT OR REPLACE INTO hospital_service_catalog (
        workspace_id, epoch, service_id, code, name_zh, name_en,
        version, active, config_json
      )
      SELECT workspace_id, ?, service_id, code, name_zh, name_en,
        version, active, config_json
      FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ?
        AND (
          json_type(config_json, '$.laboratoryService') = 'object'
          OR json_type(config_json, '$.imagingService') = 'object'
          OR json_type(config_json, '$.examinationService') = 'object'
          OR json_type(config_json, '$.pathologyService') = 'object'
        )
    `).run(toEpoch, workspaceId, fromEpoch)
  }

  seedEpochOutpatientCatalog(
    workspaceId: string,
    epoch: string,
    items: Iterable<readonly [string, string, string, string, string, number, string]>,
  ): void {
    const insertCatalog = this.#database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en,
        price_fen, version, active, config_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?)
    `)
    for (const item of items) {
      insertCatalog.run(workspaceId, epoch, ...item)
    }
  }

  seedEpochHospitalServices(
    workspaceId: string,
    epoch: string,
    services: ReadonlyArray<{
      readonly serviceId: string
      readonly code: string
      readonly nameZh: string
      readonly nameEn: string
      readonly configJson: string
    }>,
  ): void {
    const insertService = this.#database.driver.prepare(`
      INSERT INTO hospital_service_catalog (
        workspace_id, epoch, service_id, code, name_zh, name_en,
        version, active, config_json
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)
    `)
    for (const service of services) {
      insertService.run(
        workspaceId,
        epoch,
        service.serviceId,
        service.code,
        service.nameZh,
        service.nameEn,
        service.configJson,
      )
    }
  }

  seedEpochDiagnosisCatalog(
    workspaceId: string,
    epoch: string,
    diagnoses: ReadonlyArray<readonly [string, string, string, string, string]>,
  ): void {
    const insertDiagnosis = this.#database.driver.prepare(`
      INSERT INTO diagnosis_catalog (
        workspace_id, epoch, item_id, code_system, code, name_zh, name_en,
        version, active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)
    `)
    for (const diagnosis of diagnoses) {
      insertDiagnosis.run(workspaceId, epoch, ...diagnosis)
    }
  }

  /**
   * 幂等就地补齐已有工作区／世代中缺失的基线诊断目录项，不覆盖或递增已存在条目的版本。
   */
  insertDiagnosisCatalogIfAbsent(
    workspaceId: string,
    epoch: string,
    diagnoses: readonly DiagnosisCatalogSeedEntry[],
  ): number {
    const insertDiagnosis = this.#database.driver.prepare(`
      INSERT OR IGNORE INTO diagnosis_catalog (
        workspace_id, epoch, item_id, code_system, code, name_zh, name_en,
        version, active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)
    `)
    let inserted = 0
    for (const diagnosis of diagnoses) {
      inserted += insertDiagnosis.run(
        workspaceId,
        epoch,
        diagnosis.itemId,
        diagnosis.codeSystem,
        diagnosis.code,
        diagnosis.nameZh,
        diagnosis.nameEn,
      ).changes
    }
    return inserted
  }

  readOutpatientMedicationItem(
    workspaceId: string,
    epoch: string,
    catalogItemId: string,
    options?: { readonly activeOnly?: boolean; readonly medicationKindOnly?: boolean },
  ): { readonly code: string; readonly configJson: string; readonly nameZh: string } | undefined {
    const clauses = ['workspace_id = ?', 'epoch = ?', 'item_id = ?']
    if (options?.medicationKindOnly) clauses.push("kind = 'medication'")
    if (options?.activeOnly) clauses.push('active = 1')
    const row = z.object({
      code: z.string(),
      config_json: z.string(),
      name_zh: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT code, name_zh, config_json
        FROM outpatient_catalog
        WHERE ${clauses.join(' AND ')}
      `).get(workspaceId, epoch, catalogItemId),
    )
    return row === undefined ? undefined : { code: row.code, configJson: row.config_json, nameZh: row.name_zh }
  }

  listMedicationCatalogItems(
    workspaceId: string,
    epoch: string,
    options?: { readonly activeOnly?: boolean },
  ): Array<{ item_id: string; code: string; name_zh: string; config_json: string }> {
    const activeClause = options?.activeOnly ? 'AND active = 1' : ''
    return z.array(z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      name_zh: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT item_id, code, name_zh, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication' ${activeClause}
      `).all(workspaceId, epoch),
    )
  }

  listActiveHospitalServiceCatalogItems(
    workspaceId: string,
    epoch: string,
  ): Array<{ code: string; config_json: string; name_zh: string; service_id: string; version: number }> {
    return z.array(z.object({
      code: z.string(),
      config_json: z.string(),
      name_zh: z.string(),
      service_id: z.string(),
      version: z.number().int().positive(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT service_id, code, name_zh, version, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND active = 1
        ORDER BY name_zh ASC, code ASC, service_id ASC
      `).all(workspaceId, epoch),
    )
  }

  listActiveOutpatientOrderCatalogItems(
    workspaceId: string,
    epoch: string,
  ): Array<{
    code: string
    config_json: string
    item_id: string
    kind: string
    name_zh: string
    price_fen: number
    version: number
  }> {
    return z.array(z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      kind: z.string(),
      name_zh: z.string(),
      price_fen: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT item_id, kind, code, name_zh, price_fen, version, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ?
          AND kind IN ('laboratory', 'examination', 'imaging', 'pathology', 'procedure')
          AND active = 1
        ORDER BY name_zh ASC, code ASC, item_id ASC
      `).all(workspaceId, epoch),
    )
  }

  findActiveHospitalServiceCatalogItemBasic(
    workspaceId: string,
    epoch: string,
    serviceId: string,
  ): { code: string; config_json: string; name_zh: string; service_id: string } | undefined {
    return z.object({
      code: z.string(),
      config_json: z.string(),
      name_zh: z.string(),
      service_id: z.string(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT service_id, code, name_zh, config_json
        FROM hospital_service_catalog
        WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND active = 1
      `).get(workspaceId, epoch, serviceId),
    )
  }

  findActiveOutpatientCatalogItemBasic(
    workspaceId: string,
    epoch: string,
    itemId: string,
  ): { code: string; config_json: string; item_id: string; kind: string; name_zh: string } | undefined {
    return z.object({
      code: z.string(),
      config_json: z.string(),
      item_id: z.string(),
      kind: z.string(),
      name_zh: z.string(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT item_id, kind, code, name_zh, config_json
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND active = 1
      `).get(workspaceId, epoch, itemId),
    )
  }

  listOutpatientCatalogPricingByIds(
    workspaceId: string,
    epoch: string,
    itemIds: readonly string[],
  ): Map<string, { name_zh: string; name_en: string; price_fen: number }> {
    const result = new Map<string, { name_zh: string; name_en: string; price_fen: number }>()
    const unique = [...new Set(itemIds)]
    if (unique.length === 0) return result
    const placeholders = unique.map(() => '?').join(', ')
    const rows = z.array(z.object({
      item_id: z.string(),
      name_en: z.string(),
      name_zh: z.string(),
      price_fen: z.number().int().nonnegative(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT item_id, name_zh, name_en, price_fen
        FROM outpatient_catalog
        WHERE workspace_id = ? AND epoch = ? AND item_id IN (${placeholders})
      `).all(workspaceId, epoch, ...unique),
    )
    for (const row of rows) {
      result.set(row.item_id, { name_zh: row.name_zh, name_en: row.name_en, price_fen: row.price_fen })
    }
    return result
  }

  listInpatientSurgeryMaterialSnapshotsByExecutionIdsAndUseIds(
    workspaceId: string,
    epoch: string,
    executionIds: readonly string[],
    materialUseIds: readonly string[],
  ): string[] {
    if (executionIds.length === 0 || materialUseIds.length === 0) return []
    const execPlaceholders = executionIds.map(() => '?').join(', ')
    const usePlaceholders = materialUseIds.map(() => '?').join(', ')
    return z.array(z.object({ item_json: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT item_json
        FROM inpatient_surgery_material
        WHERE workspace_id = ? AND epoch = ?
          AND execution_id IN (${execPlaceholders})
          AND material_use_id IN (${usePlaceholders})
      `).all(workspaceId, epoch, ...executionIds, ...materialUseIds),
    ).map(row => row.item_json)
  }
}
