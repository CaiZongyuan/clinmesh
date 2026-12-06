import {
  virtualPatientCaseSchema,
  virtualPatientOriginSchema,
  virtualPatientReadinessSchema,
  type VirtualPatientCase,
  type VirtualPatientOrigin,
  type VirtualPatientReadiness,
} from '@clinmesh/contracts/virtual-patient'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const virtualPatientRowSchema = z.object({
  workspace_id: z.string().min(1),
  id: z.string().min(1),
  origin: virtualPatientOriginSchema,
  nature: z.enum(['simulated', 'mixed']),
  title: z.string().min(1),
  specialty_tags_json: z.string().min(2),
  readiness: virtualPatientReadinessSchema,
  coverage_score: z.number().int().min(0).max(100),
  payload_json: z.string().min(2),
  version: z.number().int().positive(),
  created_by: z.string().min(1),
  updated_by: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
}).strict()

export interface ListVirtualPatientsFilter {
  readonly origin?: VirtualPatientOrigin | undefined
  readonly specialty?: string | undefined
  readonly readiness?: VirtualPatientReadiness | undefined
  readonly minCoverage?: number | undefined
  readonly maxCoverage?: number | undefined
  readonly query?: string | undefined
}

const SELECT_COLUMNS = `
  SELECT workspace_id, id, origin, nature, title, specialty_tags_json,
    readiness, coverage_score, payload_json, version,
    created_by, updated_by, created_at, updated_at
  FROM virtual_patient_case
`

function parseStoredPayload(row: z.infer<typeof virtualPatientRowSchema>): VirtualPatientCase {
  const parsed: unknown = JSON.parse(row.payload_json)
  return virtualPatientCaseSchema.parse(parsed)
}

/**
 * Strictly owns SQL over `virtual_patient_case` (registered to `case-simulation`
 * in `apps/server/src/kernel/table-ownership.ts`).
 */
export class VirtualPatientRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  list(workspaceId: string, filter: ListVirtualPatientsFilter = {}): VirtualPatientCase[] {
    const origin = filter.origin ?? null
    const readiness = filter.readiness ?? null
    const minCoverage = filter.minCoverage ?? null
    const maxCoverage = filter.maxCoverage ?? null
    const rows = z.array(virtualPatientRowSchema).parse(
      this.#database.driver.prepare(`
        ${SELECT_COLUMNS}
        WHERE workspace_id = ?
          AND (? IS NULL OR origin = ?)
          AND (? IS NULL OR readiness = ?)
          AND (? IS NULL OR coverage_score >= ?)
          AND (? IS NULL OR coverage_score <= ?)
        ORDER BY updated_at DESC, id ASC
      `).all(
        workspaceId,
        origin,
        origin,
        readiness,
        readiness,
        minCoverage,
        minCoverage,
        maxCoverage,
        maxCoverage,
      ),
    )

    const specialtyFilter = filter.specialty?.trim().toLowerCase()
    const queryFilter = filter.query?.trim().toLowerCase()

    const results: VirtualPatientCase[] = []
    for (const row of rows) {
      const vpCase = parseStoredPayload(row)
      if (
        specialtyFilter !== undefined
        && specialtyFilter.length > 0
        && !vpCase.backbone.specialtyTags.some(tag => tag.toLowerCase() === specialtyFilter)
      ) {
        continue
      }
      if (queryFilter !== undefined && queryFilter.length > 0) {
        const haystack = [
          vpCase.id,
          vpCase.title,
          vpCase.localization.displayName,
          vpCase.localization.mrn,
          vpCase.backbone.chiefComplaint,
          vpCase.backbone.sourceDatasetId ?? '',
          vpCase.backbone.sourceCaseId ?? '',
          ...vpCase.backbone.specialtyTags,
        ].join(' ').toLowerCase()
        if (!haystack.includes(queryFilter)) {
          continue
        }
      }
      results.push(vpCase)
    }

    return results
  }

  get(workspaceId: string, id: string): VirtualPatientCase | undefined {
    const row = this.#database.driver.prepare(`
      ${SELECT_COLUMNS}
      WHERE workspace_id = ? AND id = ?
    `).get(workspaceId, id)
    if (row === undefined) return undefined
    return parseStoredPayload(virtualPatientRowSchema.parse(row))
  }

  insert(vpCase: VirtualPatientCase): VirtualPatientCase {
    const parsed = virtualPatientCaseSchema.parse(vpCase)
    this.#database.driver.prepare(`
      INSERT INTO virtual_patient_case (
        workspace_id, id, origin, nature, title, specialty_tags_json,
        readiness, coverage_score, payload_json, version,
        created_by, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      parsed.workspaceId,
      parsed.id,
      parsed.backbone.origin,
      parsed.nature,
      parsed.title,
      JSON.stringify(parsed.backbone.specialtyTags),
      parsed.coverage.readiness,
      parsed.coverage.score,
      JSON.stringify(parsed),
      parsed.version,
      parsed.createdBy,
      parsed.updatedBy,
      parsed.createdAt,
      parsed.updatedAt,
    )
    return parsed
  }

  update(vpCase: VirtualPatientCase, expectedVersion: number): boolean {
    const parsed = virtualPatientCaseSchema.parse(vpCase)
    const result = this.#database.driver.prepare(`
      UPDATE virtual_patient_case
      SET origin = ?, nature = ?, title = ?, specialty_tags_json = ?,
          readiness = ?, coverage_score = ?, payload_json = ?,
          version = ?, updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ? AND version = ?
    `).run(
      parsed.backbone.origin,
      parsed.nature,
      parsed.title,
      JSON.stringify(parsed.backbone.specialtyTags),
      parsed.coverage.readiness,
      parsed.coverage.score,
      JSON.stringify(parsed),
      parsed.version,
      parsed.updatedBy,
      parsed.updatedAt,
      parsed.workspaceId,
      parsed.id,
      expectedVersion,
    )
    return result.changes === 1
  }

  delete(workspaceId: string, id: string): boolean {
    const result = this.#database.driver.prepare(`
      DELETE FROM virtual_patient_case
      WHERE workspace_id = ? AND id = ?
    `).run(workspaceId, id)
    return result.changes === 1
  }
}
