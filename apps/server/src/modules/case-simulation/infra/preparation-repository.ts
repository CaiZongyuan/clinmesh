import {
  imagingCaseBindingSchema,
  imagingCasePreparationSchema,
  type ImagingCaseBinding,
  type ImagingCasePreparation,
} from '@clinmesh/contracts/imaging'
import {
  pathologyCaseBindingSchema,
  pathologyCasePreparationSchema,
  type PathologyCaseBinding,
  type PathologyCasePreparation,
} from '@clinmesh/contracts/pathology'
import {
  investigationResultSnapshotSchema,
  type InvestigationResultSnapshot,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { OutpatientCaseRepository } from '../../outpatient/index.ts'

// ── ImagingPreparationRepository ────────────────────────────────────────────

const imagingPreparationRowSchema = z.object({
  case_id: z.string().min(1),
  catalog_hash: z.string().regex(/^[a-f0-9]{64}$/),
  catalog_pack_id: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  exams_json: z.string().min(1),
  profile_id: z.string().min(1),
  profile_revision: z.number().int().positive(),
  revision: z.number().int().positive(),
  rule_version: z.number().int().positive(),
  source_hash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

const imagingBindingRowSchema = z.object({
  asset_id: z.string().min(1),
  bound_at: z.iso.datetime({ offset: true }),
  exam_code: z.string().min(1),
  matching_profile_id: z.string().min(1),
  preparation_revision: z.number().int().positive(),
  report_revision: z.number().int().positive(),
}).strict()

const selectImagingPreparation = `
  SELECT case_id, revision, profile_id, profile_revision, source_hash,
    catalog_pack_id, rule_version, catalog_hash, exams_json, created_at
  FROM imaging_case_preparation
`

const libraryCaseClause = `
  FROM synthetic_case_instance AS synthetic_case
  WHERE synthetic_case.workspace_id = ? AND synthetic_case.status != 'retired'
`

const latestImagingPreparationSubquery = `
  SELECT preparation.catalog_hash
  FROM imaging_case_preparation AS preparation
  WHERE preparation.workspace_id = synthetic_case.workspace_id
    AND preparation.case_id = synthetic_case.case_id
  ORDER BY preparation.revision DESC
  LIMIT 1
`

export class ImagingPreparationRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  latest(workspaceId: string, caseId: string): ImagingCasePreparation | undefined {
    const row = this.#database.driver.prepare(`${selectImagingPreparation}
      WHERE workspace_id = ? AND case_id = ?
      ORDER BY revision DESC
      LIMIT 1
    `).get(workspaceId, caseId)
    return row === undefined ? undefined : this.#mapPreparation(imagingPreparationRowSchema.parse(row))
  }

  latestForLibrary(workspaceId: string): ImagingCasePreparation[] {
    return z.array(imagingPreparationRowSchema).parse(this.#database.driver.prepare(`${selectImagingPreparation}
      WHERE workspace_id = ?
        AND case_id IN (SELECT synthetic_case.case_id ${libraryCaseClause})
        AND revision = (
          SELECT MAX(latest.revision)
          FROM imaging_case_preparation AS latest
          WHERE latest.workspace_id = imaging_case_preparation.workspace_id
            AND latest.case_id = imaging_case_preparation.case_id
        )
      ORDER BY case_id
    `).all(workspaceId, workspaceId)).map(row => this.#mapPreparation(row))
  }

  libraryCaseCount(workspaceId: string): number {
    return z.object({ total: z.number().int().nonnegative() }).parse(this.#database.driver.prepare(`
      SELECT COUNT(*) AS total ${libraryCaseClause}
    `).get(workspaceId)).total
  }

  casesNeedingPreparation(workspaceId: string, catalogHash: string, limit: number): {
    caseIds: string[]
    total: number
  } {
    const pending = `${libraryCaseClause} AND COALESCE((${latestImagingPreparationSubquery}), '') != ?`
    return {
      caseIds: z.array(z.object({ case_id: z.string().min(1) })).parse(this.#database.driver.prepare(`
        SELECT synthetic_case.case_id ${pending}
        ORDER BY synthetic_case.case_id
        LIMIT ?
      `).all(workspaceId, catalogHash, limit)).map(row => row.case_id),
      total: z.object({ total: z.number().int().nonnegative() }).parse(this.#database.driver.prepare(`
        SELECT COUNT(*) AS total ${pending}
      `).get(workspaceId, catalogHash)).total,
    }
  }

  started(workspaceId: string, caseId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present
      FROM synthetic_case_materialization
      WHERE workspace_id = ? AND case_id = ?
      LIMIT 1
    `).get(workspaceId, caseId) !== undefined
  }

  append(
    preparation: Omit<ImagingCasePreparation, 'revision'>,
    workspaceId: string,
    actorId: string,
  ): ImagingCasePreparation {
    const revision = (this.latest(workspaceId, preparation.caseId)?.revision ?? 0) + 1
    const parsed = imagingCasePreparationSchema.parse({ ...preparation, revision })
    this.#database.driver.prepare(`
      INSERT INTO imaging_case_preparation (
        workspace_id, case_id, revision, profile_id, profile_revision, source_hash,
        catalog_pack_id, rule_version, catalog_hash, exams_json, created_by_actor_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      workspaceId,
      parsed.caseId,
      parsed.revision,
      parsed.profileId,
      parsed.profileRevision,
      parsed.sourceHash,
      parsed.catalog.packId,
      parsed.catalog.ruleVersion,
      parsed.catalog.hash,
      JSON.stringify(parsed.exams),
      actorId,
      parsed.createdAt,
    )
    return parsed
  }

  bindings(workspaceId: string, caseId: string, sourceHash: string): ImagingCaseBinding[] {
    return z.array(imagingBindingRowSchema).parse(this.#database.driver.prepare(`
      SELECT exam_code, preparation_revision, matching_profile_id, asset_id, report_revision, bound_at
      FROM imaging_case_binding
      WHERE workspace_id = ? AND case_id = ? AND source_hash = ?
      ORDER BY exam_code
    `).all(workspaceId, caseId, sourceHash)).map(row => imagingCaseBindingSchema.parse({
      assetId: row.asset_id,
      boundAt: row.bound_at,
      examCode: row.exam_code,
      matchingProfileId: row.matching_profile_id,
      preparationRevision: row.preparation_revision,
      reportRevision: row.report_revision,
    }))
  }

  bindingRecord(workspaceId: string, caseId: string, sourceHash: string, examCode: string): {
    assetId: string
    assetOutput: unknown
    reportContentSha256: string
    reportRevision: number
  } | undefined {
    const row = z.object({
      asset_id: z.string().min(1),
      asset_output_json: z.string().min(1),
      report_content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
      report_revision: z.number().int().positive(),
    }).strict().optional().parse(this.#database.driver.prepare(`
      SELECT asset_id, asset_output_json, report_revision, report_content_sha256
      FROM imaging_case_binding
      WHERE workspace_id = ? AND case_id = ? AND source_hash = ? AND exam_code = ?
    `).get(workspaceId, caseId, sourceHash, examCode))
    return row === undefined
      ? undefined
      : {
          assetId: row.asset_id,
          assetOutput: JSON.parse(row.asset_output_json),
          reportContentSha256: row.report_content_sha256,
          reportRevision: row.report_revision,
        }
  }

  clearBindings(workspaceId: string, caseId: string, sourceHash: string): void {
    this.#database.driver.prepare(`
      DELETE FROM imaging_case_binding
      WHERE workspace_id = ? AND case_id = ? AND source_hash = ?
    `).run(workspaceId, caseId, sourceHash)
  }

  bind(input: ImagingCaseBinding & {
    assetOutput: unknown
    caseId: string
    reportContentSha256: string
    sourceHash: string
    workspaceId: string
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO imaging_case_binding (
        workspace_id, case_id, source_hash, exam_code, preparation_revision, matching_profile_id,
        asset_id, asset_output_json, report_revision, report_content_sha256, bound_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.workspaceId,
      input.caseId,
      input.sourceHash,
      input.examCode,
      input.preparationRevision,
      input.matchingProfileId,
      input.assetId,
      JSON.stringify(input.assetOutput),
      input.reportRevision,
      input.reportContentSha256,
      input.boundAt,
    )
  }

  #mapPreparation(row: z.infer<typeof imagingPreparationRowSchema>): ImagingCasePreparation {
    return imagingCasePreparationSchema.parse({
      caseId: row.case_id,
      catalog: { hash: row.catalog_hash, packId: row.catalog_pack_id, ruleVersion: row.rule_version },
      createdAt: row.created_at,
      exams: JSON.parse(row.exams_json),
      profileId: row.profile_id,
      profileRevision: row.profile_revision,
      revision: row.revision,
      sourceHash: row.source_hash,
    })
  }
}

// ── PathologyPreparationRepository ──────────────────────────────────────────

const pathologyPreparationRowSchema = imagingPreparationRowSchema

const pathologyBindingRowSchema = z.object({
  asset_id: z.string().min(1),
  bound_at: z.iso.datetime({ offset: true }),
  exam_code: z.string().min(1),
  matching_profile_id: z.string().min(1),
  preparation_revision: z.number().int().positive(),
  report_revision: z.number().int().positive(),
  source_procedure_reference: z.string().min(1),
}).strict()

const selectPathologyPreparation = `
  SELECT case_id, revision, profile_id, profile_revision, source_hash,
    catalog_pack_id, rule_version, catalog_hash, exams_json, created_at
  FROM pathology_case_preparation
`

const latestPathologyPreparationSubquery = `
  SELECT preparation.catalog_hash
  FROM pathology_case_preparation AS preparation
  WHERE preparation.workspace_id = synthetic_case.workspace_id
    AND preparation.case_id = synthetic_case.case_id
  ORDER BY preparation.revision DESC
  LIMIT 1
`

export interface PathologyPreparationRepositoryDeps {
  readonly outpatientCases?: OutpatientCaseRepository
}

export class PathologyPreparationRepository {
  readonly #database: ClinMeshDatabase
  readonly #outpatientCases: OutpatientCaseRepository

  constructor(database: ClinMeshDatabase, deps: PathologyPreparationRepositoryDeps = {}) {
    this.#database = database
    this.#outpatientCases = deps.outpatientCases ?? new OutpatientCaseRepository(database)
  }

  latest(workspaceId: string, caseId: string): PathologyCasePreparation | undefined {
    const row = this.#database.driver.prepare(`${selectPathologyPreparation}
      WHERE workspace_id = ? AND case_id = ?
      ORDER BY revision DESC
      LIMIT 1
    `).get(workspaceId, caseId)
    return row === undefined ? undefined : this.#mapPreparation(pathologyPreparationRowSchema.parse(row))
  }

  latestForLibrary(workspaceId: string): PathologyCasePreparation[] {
    return z.array(pathologyPreparationRowSchema).parse(this.#database.driver.prepare(`${selectPathologyPreparation}
      WHERE workspace_id = ?
        AND case_id IN (SELECT synthetic_case.case_id ${libraryCaseClause})
        AND revision = (
          SELECT MAX(latest.revision)
          FROM pathology_case_preparation AS latest
          WHERE latest.workspace_id = pathology_case_preparation.workspace_id
            AND latest.case_id = pathology_case_preparation.case_id
        )
      ORDER BY case_id
    `).all(workspaceId, workspaceId)).map(row => this.#mapPreparation(row))
  }

  libraryCaseCount(workspaceId: string): number {
    return z.object({ total: z.number().int().nonnegative() }).parse(this.#database.driver.prepare(`
      SELECT COUNT(*) AS total ${libraryCaseClause}
    `).get(workspaceId)).total
  }

  casesNeedingPreparation(workspaceId: string, catalogHash: string, limit: number): {
    caseIds: string[]
    total: number
  } {
    const pending = `${libraryCaseClause} AND COALESCE((${latestPathologyPreparationSubquery}), '') != ?`
    return {
      caseIds: z.array(z.object({ case_id: z.string().min(1) })).parse(this.#database.driver.prepare(`
        SELECT synthetic_case.case_id ${pending}
        ORDER BY synthetic_case.case_id
        LIMIT ?
      `).all(workspaceId, catalogHash, limit)).map(row => row.case_id),
      total: z.object({ total: z.number().int().nonnegative() }).parse(this.#database.driver.prepare(`
        SELECT COUNT(*) AS total ${pending}
      `).get(workspaceId, catalogHash)).total,
    }
  }

  started(workspaceId: string, caseId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present
      FROM synthetic_case_materialization
      WHERE workspace_id = ? AND case_id = ?
      LIMIT 1
    `).get(workspaceId, caseId) !== undefined
  }

  /** 本院门诊病例（按病例或就诊标识）在当前 Epoch 对应的合成病例；不是由合成病例开始的就诊返回 undefined。 */
  materializedCase(
    workspaceId: string,
    epoch: string,
    key: { encounterId: string } | { outpatientCaseId: string },
  ): string | undefined {
    const [directColumn, value] = 'encounterId' in key
      ? ['encounter_id', key.encounterId] as const
      : ['outpatient_case_id', key.outpatientCaseId] as const
    const direct = z.object({ case_id: z.string().min(1) }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id
        FROM synthetic_case_materialization
        WHERE workspace_id = ? AND epoch = ? AND ${directColumn} = ?
        LIMIT 1
      `).get(workspaceId, epoch, value),
    )?.case_id
    if (direct !== undefined) return direct
    const binding = this.#outpatientCases.findCaseSourceBindingByVisitKey({ workspaceId, epoch }, key)
    if (binding === undefined) return undefined
    return z.object({ case_id: z.string().min(1) }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id
        FROM synthetic_case_materialization
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND case_id = ?
        LIMIT 1
      `).get(workspaceId, epoch, binding.patientId, binding.sourceCaseId),
    )?.case_id
  }

  append(
    preparation: Omit<PathologyCasePreparation, 'revision'>,
    workspaceId: string,
    actorId: string,
  ): PathologyCasePreparation {
    const revision = (this.latest(workspaceId, preparation.caseId)?.revision ?? 0) + 1
    const parsed = pathologyCasePreparationSchema.parse({ ...preparation, revision })
    this.#database.driver.prepare(`
      INSERT INTO pathology_case_preparation (
        workspace_id, case_id, revision, profile_id, profile_revision, source_hash,
        catalog_pack_id, rule_version, catalog_hash, exams_json, created_by_actor_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      workspaceId,
      parsed.caseId,
      parsed.revision,
      parsed.profileId,
      parsed.profileRevision,
      parsed.sourceHash,
      parsed.catalog.packId,
      parsed.catalog.ruleVersion,
      parsed.catalog.hash,
      JSON.stringify(parsed.exams),
      actorId,
      parsed.createdAt,
    )
    return parsed
  }

  bindings(workspaceId: string, caseId: string, sourceHash: string): PathologyCaseBinding[] {
    return z.array(pathologyBindingRowSchema).parse(this.#database.driver.prepare(`
      SELECT exam_code, source_procedure_reference, preparation_revision, matching_profile_id,
        asset_id, report_revision, bound_at
      FROM pathology_case_binding
      WHERE workspace_id = ? AND case_id = ? AND source_hash = ?
      ORDER BY exam_code, source_procedure_reference
    `).all(workspaceId, caseId, sourceHash)).map(row => pathologyCaseBindingSchema.parse({
      assetId: row.asset_id,
      boundAt: row.bound_at,
      examCode: row.exam_code,
      matchingProfileId: row.matching_profile_id,
      preparationRevision: row.preparation_revision,
      reportRevision: row.report_revision,
      sourceProcedureReference: row.source_procedure_reference,
    }))
  }

  bindingRecord(input: {
    caseId: string
    examCode: string
    sourceHash: string
    sourceProcedureReference: string
    workspaceId: string
  }): {
    assetId: string
    assetOutput: unknown
    reportContentSha256: string
    reportRevision: number
  } | undefined {
    const row = z.object({
      asset_id: z.string().min(1),
      asset_output_json: z.string().min(1),
      report_content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
      report_revision: z.number().int().positive(),
    }).strict().optional().parse(this.#database.driver.prepare(`
      SELECT asset_id, asset_output_json, report_revision, report_content_sha256
      FROM pathology_case_binding
      WHERE workspace_id = ? AND case_id = ? AND source_hash = ? AND exam_code = ?
        AND source_procedure_reference = ?
    `).get(input.workspaceId, input.caseId, input.sourceHash, input.examCode, input.sourceProcedureReference))
    return row === undefined
      ? undefined
      : {
          assetId: row.asset_id,
          assetOutput: JSON.parse(row.asset_output_json),
          reportContentSha256: row.report_content_sha256,
          reportRevision: row.report_revision,
        }
  }

  clearBindings(workspaceId: string, caseId: string, sourceHash: string): void {
    this.#database.driver.prepare(`
      DELETE FROM pathology_case_binding
      WHERE workspace_id = ? AND case_id = ? AND source_hash = ?
    `).run(workspaceId, caseId, sourceHash)
  }

  bind(input: PathologyCaseBinding & {
    assetOutput: unknown
    caseId: string
    reportContentSha256: string
    sourceHash: string
    workspaceId: string
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO pathology_case_binding (
        workspace_id, case_id, source_hash, exam_code, source_procedure_reference, preparation_revision,
        matching_profile_id, asset_id, asset_output_json, report_revision, report_content_sha256, bound_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.workspaceId,
      input.caseId,
      input.sourceHash,
      input.examCode,
      input.sourceProcedureReference,
      input.preparationRevision,
      input.matchingProfileId,
      input.assetId,
      JSON.stringify(input.assetOutput),
      input.reportRevision,
      input.reportContentSha256,
      input.boundAt,
    )
  }

  #mapPreparation(row: z.infer<typeof pathologyPreparationRowSchema>): PathologyCasePreparation {
    return pathologyCasePreparationSchema.parse({
      caseId: row.case_id,
      catalog: { hash: row.catalog_hash, packId: row.catalog_pack_id, ruleVersion: row.rule_version },
      createdAt: row.created_at,
      exams: JSON.parse(row.exams_json),
      profileId: row.profile_id,
      profileRevision: row.profile_revision,
      revision: row.revision,
      sourceHash: row.source_hash,
    })
  }
}

// ── InvestigationResultRepository ───────────────────────────────────────────

const investigationResultRowSchema = z.object({
  case_id: z.string().min(1),
  catalog_item_id: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  input_hash: z.string().regex(/^[a-f0-9]{64}$/),
  model_id: z.string().min(1).nullable(),
  output_hash: z.string().regex(/^[a-f0-9]{64}$/),
  prompt_hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  prompt_version: z.string().min(1).nullable(),
  provenance_json: z.string().nullable(),
  requested_concept_json: z.string(),
  result_json: z.string(),
  snapshot_id: z.string().min(1),
  source: z.enum(['synthea-exact', 'case-truth-exact', 'investigation-agent']),
  source_detail: z.enum(['adult-reference-baseline', 'mixed']).nullable(),
  workspace_id: z.string().min(1),
}).strict()

const selectInvestigationSnapshot = `
  SELECT workspace_id, snapshot_id, case_id, catalog_item_id,
    requested_concept_json, result_json, source, source_detail, provenance_json, model_id,
    prompt_version, prompt_hash, input_hash, output_hash, created_at
  FROM investigation_result_snapshot
`

export class InvestigationResultRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  getByCaseItem(
    workspaceId: string,
    caseId: string,
    catalogItemId: string,
  ): InvestigationResultSnapshot | undefined {
    const row = this.#database.driver.prepare(`${selectInvestigationSnapshot}
      WHERE workspace_id = ? AND case_id = ? AND catalog_item_id = ?
      ORDER BY created_at DESC, snapshot_id DESC
      LIMIT 1
    `).get(workspaceId, caseId, catalogItemId)
    return row === undefined ? undefined : this.#map(investigationResultRowSchema.parse(row))
  }

  getByEvidence(
    workspaceId: string,
    caseId: string,
    catalogItemId: string,
    inputHash: string,
  ): InvestigationResultSnapshot | undefined {
    const row = this.#database.driver.prepare(`${selectInvestigationSnapshot}
      WHERE workspace_id = ? AND case_id = ? AND catalog_item_id = ? AND input_hash = ?
    `).get(workspaceId, caseId, catalogItemId, inputHash)
    return row === undefined ? undefined : this.#map(investigationResultRowSchema.parse(row))
  }

  getById(workspaceId: string, snapshotId: string): InvestigationResultSnapshot | undefined {
    const row = this.#database.driver.prepare(`${selectInvestigationSnapshot}
      WHERE workspace_id = ? AND snapshot_id = ?
    `).get(workspaceId, snapshotId)
    return row === undefined ? undefined : this.#map(investigationResultRowSchema.parse(row))
  }

  createOrGet(snapshot: InvestigationResultSnapshot): InvestigationResultSnapshot {
    const parsed = investigationResultSnapshotSchema.parse(snapshot)
    this.#database.driver.prepare(`
      INSERT INTO investigation_result_snapshot (
        workspace_id, snapshot_id, case_id, catalog_item_id,
        requested_concept_json, result_json, source, source_detail, provenance_json, model_id,
        prompt_version, prompt_hash, input_hash, output_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, case_id, catalog_item_id, input_hash) DO NOTHING
    `).run(
      parsed.workspaceId,
      parsed.snapshotId,
      parsed.caseId,
      parsed.catalogItemId,
      JSON.stringify(parsed.requestedConcept),
      JSON.stringify(parsed.content),
      parsed.source === 'adult-reference-baseline'
        || (parsed.source === 'mixed' && parsed.model === null)
        ? 'synthea-exact'
        : parsed.source === 'mixed' ? 'investigation-agent' : parsed.source,
      parsed.source === 'adult-reference-baseline' || parsed.source === 'mixed'
        ? parsed.source
        : null,
      parsed.provenance === undefined ? null : JSON.stringify(parsed.provenance),
      parsed.model,
      parsed.promptVersion,
      parsed.promptHash,
      parsed.inputHash,
      parsed.outputHash,
      parsed.createdAt,
    )
    return this.getByEvidence(
      parsed.workspaceId,
      parsed.caseId,
      parsed.catalogItemId,
      parsed.inputHash,
    )!
  }

  #map(row: z.infer<typeof investigationResultRowSchema>): InvestigationResultSnapshot {
    return investigationResultSnapshotSchema.parse({
      caseId: row.case_id,
      catalogItemId: row.catalog_item_id,
      content: JSON.parse(row.result_json),
      createdAt: row.created_at,
      inputHash: row.input_hash,
      model: row.model_id,
      outputHash: row.output_hash,
      promptHash: row.prompt_hash,
      promptVersion: row.prompt_version,
      ...(row.provenance_json === null ? {} : { provenance: JSON.parse(row.provenance_json) }),
      requestedConcept: JSON.parse(row.requested_concept_json),
      snapshotId: row.snapshot_id,
      source: row.source_detail ?? row.source,
      workspaceId: row.workspace_id,
    })
  }
}
