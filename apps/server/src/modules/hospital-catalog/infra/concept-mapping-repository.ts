import {
  conceptDomainSchema,
  conceptMappingReviewStatusSchema,
  hospitalConceptMappingSourceKindSchema,
  skosMappingRelationSchema,
  type ConceptDomain,
  type ConceptMappingReviewStatus,
  type HospitalConceptMappingRecord,
  type HospitalConceptMappingSourceKind,
} from '@clinmesh/contracts/concept-vocabulary'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

const hospitalConceptMappingRowSchema = z.object({
  approved_at: z.string().nullable(),
  created_at: z.string(),
  deprecated_at: z.string().nullable(),
  domain: conceptDomainSchema,
  effective_date: z.string(),
  epoch: z.string(),
  hospital_id: z.string(),
  mapping_id: z.string(),
  mapping_version: z.string(),
  notes_zh: z.string().nullable(),
  proposed_by_actor_id: z.string().nullable(),
  rejected_at: z.string().nullable(),
  relation: skosMappingRelationSchema,
  review_status: conceptMappingReviewStatusSchema,
  reviewer_actor_id: z.string().nullable(),
  reviewer_id: z.string().nullable(),
  source_code: z.string(),
  source_display: z.string(),
  source_kind: hospitalConceptMappingSourceKindSchema,
  source_system: z.string(),
  supersedes_mapping_id: z.string().nullable(),
  target_concept_code: z.string(),
  updated_at: z.string(),
  workspace_id: z.string(),
})

export type HospitalConceptMappingRow = z.infer<typeof hospitalConceptMappingRowSchema>

export interface MappingKey {
  readonly hospitalId: string
  readonly sourceSystem: string
  readonly sourceCode: string
  readonly targetConceptCode: string
}

export interface InsertHospitalConceptMappingRow {
  readonly workspaceId: string
  readonly epoch: string
  readonly mappingId: string
  readonly hospitalId: string
  readonly domain: ConceptDomain
  readonly sourceSystem: string
  readonly sourceCode: string
  readonly sourceDisplay: string
  readonly targetConceptCode: string
  readonly relation: HospitalConceptMappingRow['relation']
  readonly reviewStatus: ConceptMappingReviewStatus
  readonly reviewerId: string | null
  readonly reviewerActorId: string | null
  readonly proposedByActorId: string | null
  readonly mappingVersion: string
  readonly effectiveDate: string
  readonly supersedesMappingId: string | null
  readonly approvedAt: string | null
  readonly rejectedAt: string | null
  readonly deprecatedAt: string | null
  readonly notesZh: string | null
  readonly sourceKind: HospitalConceptMappingSourceKind
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ListHospitalConceptMappingsFilter {
  readonly domain?: ConceptDomain
  readonly hospitalId?: string
  readonly page: number
  readonly pageSize: number
  readonly reviewQueueOnly?: boolean
  readonly reviewStatus?: ConceptMappingReviewStatus
  readonly sourceCode?: string
  readonly sourceKind?: HospitalConceptMappingSourceKind
  readonly sourceSystem?: string
  readonly targetConceptCode?: string
}

export function mapRowToConceptMappingRecord(
  row: HospitalConceptMappingRow,
): HospitalConceptMappingRecord {
  return {
    approvedAt: row.approved_at,
    createdAt: row.created_at,
    deprecatedAt: row.deprecated_at,
    domain: row.domain,
    effectiveDate: row.effective_date,
    hospitalId: row.hospital_id,
    mappingId: row.mapping_id,
    mappingVersion: row.mapping_version,
    notesZh: row.notes_zh,
    proposedByActorId: row.proposed_by_actor_id,
    rejectedAt: row.rejected_at,
    relation: row.relation,
    reviewStatus: row.review_status,
    reviewerActorId: row.reviewer_actor_id,
    reviewerId: row.reviewer_id,
    sourceCode: row.source_code,
    sourceDisplay: row.source_display,
    sourceKind: row.source_kind,
    sourceSystem: row.source_system,
    supersedesMappingId: row.supersedes_mapping_id,
    targetConceptCode: row.target_concept_code,
    updatedAt: row.updated_at,
  }
}

/**
 * Infrastructure SQLite repository for `hospital-catalog`-owned table `hospital_concept_mapping`.
 */
export class ConceptMappingRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  list(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    filter: ListHospitalConceptMappingsFilter,
  ): { readonly items: HospitalConceptMappingRow[]; readonly total: number } {
    const clauses: string[] = ['workspace_id = ?', 'epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]

    if (filter.reviewQueueOnly === true) {
      if (filter.reviewStatus !== undefined && filter.reviewStatus !== 'proposed') {
        return { items: [], total: 0 }
      }
      clauses.push("review_status = 'proposed'")
    } else if (filter.reviewStatus !== undefined) {
      clauses.push('review_status = ?')
      params.push(filter.reviewStatus)
    }

    if (filter.hospitalId !== undefined) {
      clauses.push('hospital_id = ?')
      params.push(filter.hospitalId)
    }
    if (filter.domain !== undefined) {
      clauses.push('domain = ?')
      params.push(filter.domain)
    }
    if (filter.sourceSystem !== undefined) {
      clauses.push('source_system = ?')
      params.push(filter.sourceSystem)
    }
    if (filter.sourceCode !== undefined) {
      clauses.push('source_code = ?')
      params.push(filter.sourceCode)
    }
    if (filter.targetConceptCode !== undefined) {
      clauses.push('target_concept_code = ?')
      params.push(filter.targetConceptCode)
    }
    if (filter.sourceKind !== undefined) {
      clauses.push('source_kind = ?')
      params.push(filter.sourceKind)
    }

    const whereClause = clauses.join(' AND ')
    const orderBy = filter.reviewQueueOnly === true
      ? 'created_at ASC, mapping_id ASC'
      : 'created_at DESC, mapping_id ASC'

    const countRow = z.object({ total: z.number().int().nonnegative() }).parse(
      this.#database.driver
        .prepare(`SELECT COUNT(*) AS total FROM hospital_concept_mapping WHERE ${whereClause}`)
        .get(...params),
    )

    const offset = (filter.page - 1) * filter.pageSize
    const rows = z.array(hospitalConceptMappingRowSchema).parse(
      this.#database.driver
        .prepare(`
          SELECT * FROM hospital_concept_mapping
          WHERE ${whereClause}
          ORDER BY ${orderBy}
          LIMIT ? OFFSET ?
        `)
        .all(...params, filter.pageSize, offset),
    )

    return { items: rows, total: countRow.total }
  }

  listAllForScope(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    options?: { readonly hospitalId?: string },
  ): HospitalConceptMappingRow[] {
    if (options?.hospitalId !== undefined) {
      return z.array(hospitalConceptMappingRowSchema).parse(
        this.#database.driver
          .prepare(`
            SELECT * FROM hospital_concept_mapping
            WHERE workspace_id = ? AND epoch = ? AND hospital_id = ?
            ORDER BY created_at ASC, mapping_id ASC
          `)
          .all(scope.workspaceId, scope.epoch, options.hospitalId),
      )
    }
    return z.array(hospitalConceptMappingRowSchema).parse(
      this.#database.driver
        .prepare(`
          SELECT * FROM hospital_concept_mapping
          WHERE workspace_id = ? AND epoch = ?
          ORDER BY created_at ASC, mapping_id ASC
        `)
        .all(scope.workspaceId, scope.epoch),
    )
  }

  findById(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    mappingId: string,
  ): HospitalConceptMappingRow | undefined {
    const raw = this.#database.driver
      .prepare(`
        SELECT * FROM hospital_concept_mapping
        WHERE workspace_id = ? AND epoch = ? AND mapping_id = ?
      `)
      .get(scope.workspaceId, scope.epoch, mappingId)
    return raw === undefined ? undefined : hospitalConceptMappingRowSchema.parse(raw)
  }

  findPendingByMappingKey(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    key: MappingKey,
  ): HospitalConceptMappingRow | undefined {
    const raw = this.#database.driver
      .prepare(`
        SELECT * FROM hospital_concept_mapping
        WHERE workspace_id = ? AND epoch = ?
          AND hospital_id = ? AND source_system = ? AND source_code = ? AND target_concept_code = ?
          AND review_status IN ('proposed', 'reviewed')
        LIMIT 1
      `)
      .get(scope.workspaceId, scope.epoch, key.hospitalId, key.sourceSystem, key.sourceCode, key.targetConceptCode)
    return raw === undefined ? undefined : hospitalConceptMappingRowSchema.parse(raw)
  }

  findApprovedByMappingKey(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    key: MappingKey,
  ): HospitalConceptMappingRow | undefined {
    const raw = this.#database.driver
      .prepare(`
        SELECT * FROM hospital_concept_mapping
        WHERE workspace_id = ? AND epoch = ?
          AND hospital_id = ? AND source_system = ? AND source_code = ? AND target_concept_code = ?
          AND review_status = 'approved'
        LIMIT 1
      `)
      .get(scope.workspaceId, scope.epoch, key.hospitalId, key.sourceSystem, key.sourceCode, key.targetConceptCode)
    return raw === undefined ? undefined : hospitalConceptMappingRowSchema.parse(raw)
  }

  listDeprecatedByMappingKey(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    key: MappingKey,
  ): HospitalConceptMappingRow[] {
    return z.array(hospitalConceptMappingRowSchema).parse(
      this.#database.driver
        .prepare(`
          SELECT * FROM hospital_concept_mapping
          WHERE workspace_id = ? AND epoch = ?
            AND hospital_id = ? AND source_system = ? AND source_code = ? AND target_concept_code = ?
            AND review_status = 'deprecated'
            AND deprecated_at IS NOT NULL
        `)
        .all(scope.workspaceId, scope.epoch, key.hospitalId, key.sourceSystem, key.sourceCode, key.targetConceptCode),
    )
  }

  listApprovedExactBySource(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly domain: ConceptDomain
      readonly hospitalId: string
      readonly sourceCode: string
      readonly sourceSystem: string
    },
  ): HospitalConceptMappingRow[] {
    return z.array(hospitalConceptMappingRowSchema).parse(
      this.#database.driver
        .prepare(`
          SELECT * FROM hospital_concept_mapping
          WHERE workspace_id = ? AND epoch = ?
            AND hospital_id = ? AND domain = ? AND source_system = ? AND source_code = ?
            AND relation = 'exact'
            AND review_status = 'approved'
          ORDER BY approved_at DESC, mapping_id ASC
        `)
        .all(scope.workspaceId, scope.epoch, input.hospitalId, input.domain, input.sourceSystem, input.sourceCode),
    )
  }

  listDeprecatedExactBySource(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly domain: ConceptDomain
      readonly hospitalId: string
      readonly sourceCode: string
      readonly sourceSystem: string
    },
  ): HospitalConceptMappingRow[] {
    return z.array(hospitalConceptMappingRowSchema).parse(
      this.#database.driver
        .prepare(`
          SELECT * FROM hospital_concept_mapping
          WHERE workspace_id = ? AND epoch = ?
            AND hospital_id = ? AND domain = ? AND source_system = ? AND source_code = ?
            AND relation = 'exact'
            AND review_status = 'deprecated'
            AND deprecated_at IS NOT NULL
        `)
        .all(scope.workspaceId, scope.epoch, input.hospitalId, input.domain, input.sourceSystem, input.sourceCode),
    )
  }

  findBySupersedesMappingId(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    supersedesMappingId: string,
  ): HospitalConceptMappingRow | undefined {
    const raw = this.#database.driver
      .prepare(`
        SELECT * FROM hospital_concept_mapping
        WHERE workspace_id = ? AND epoch = ? AND supersedes_mapping_id = ?
        LIMIT 1
      `)
      .get(scope.workspaceId, scope.epoch, supersedesMappingId)
    return raw === undefined ? undefined : hospitalConceptMappingRowSchema.parse(raw)
  }

  listExactEligibleCandidatesBySource(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly domain?: ConceptDomain
      readonly hospitalId?: string
      readonly sourceCode: string
      readonly sourceSystem?: string
    },
  ): HospitalConceptMappingRow[] {
    const clauses: string[] = [
      'workspace_id = ?',
      'epoch = ?',
      'source_code = ?',
      "relation = 'exact'",
      "review_status IN ('approved', 'deprecated')",
      'approved_at IS NOT NULL',
    ]
    const params: unknown[] = [scope.workspaceId, scope.epoch, input.sourceCode]

    if (input.sourceSystem !== undefined) {
      clauses.push('source_system = ?')
      params.push(input.sourceSystem)
    }
    if (input.domain !== undefined) {
      clauses.push('domain = ?')
      params.push(input.domain)
    }
    if (input.hospitalId !== undefined) {
      clauses.push('hospital_id = ?')
      params.push(input.hospitalId)
    }

    return z.array(hospitalConceptMappingRowSchema).parse(
      this.#database.driver
        .prepare(`
          SELECT * FROM hospital_concept_mapping
          WHERE ${clauses.join(' AND ')}
          ORDER BY
            CASE WHEN review_status = 'approved' THEN 0 ELSE 1 END ASC,
            effective_date DESC,
            approved_at DESC,
            mapping_id ASC
        `)
        .all(...params),
    )
  }

  listExactEligibleCandidatesForScope(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly domain?: ConceptDomain
      readonly hospitalId?: string
    } = {},
  ): HospitalConceptMappingRow[] {
    const clauses: string[] = [
      'workspace_id = ?',
      'epoch = ?',
      "relation = 'exact'",
      "review_status IN ('approved', 'deprecated')",
      'approved_at IS NOT NULL',
    ]
    const params: unknown[] = [scope.workspaceId, scope.epoch]

    if (input.domain !== undefined) {
      clauses.push('domain = ?')
      params.push(input.domain)
    }
    if (input.hospitalId !== undefined) {
      clauses.push('hospital_id = ?')
      params.push(input.hospitalId)
    }

    return z.array(hospitalConceptMappingRowSchema).parse(
      this.#database.driver
        .prepare(`
          SELECT * FROM hospital_concept_mapping
          WHERE ${clauses.join(' AND ')}
          ORDER BY
            CASE WHEN review_status = 'approved' THEN 0 ELSE 1 END ASC,
            effective_date DESC,
            approved_at DESC,
            mapping_id ASC
        `)
        .all(...params),
    )
  }

  insert(row: InsertHospitalConceptMappingRow): void {
    this.#database.driver
      .prepare(`
        INSERT INTO hospital_concept_mapping (
          workspace_id, epoch, mapping_id, hospital_id, domain,
          source_system, source_code, source_display, target_concept_code,
          relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
          mapping_version, effective_date, supersedes_mapping_id,
          approved_at, rejected_at, deprecated_at, notes_zh, source_kind,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?
        )
      `)
      .run(
        row.workspaceId,
        row.epoch,
        row.mappingId,
        row.hospitalId,
        row.domain,
        row.sourceSystem,
        row.sourceCode,
        row.sourceDisplay,
        row.targetConceptCode,
        row.relation,
        row.reviewStatus,
        row.reviewerId,
        row.reviewerActorId,
        row.proposedByActorId,
        row.mappingVersion,
        row.effectiveDate,
        row.supersedesMappingId,
        row.approvedAt,
        row.rejectedAt,
        row.deprecatedAt,
        row.notesZh,
        row.sourceKind,
        row.createdAt,
        row.updatedAt,
      )
  }

  markApproved(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly mappingId: string
    readonly reviewerId: string
    readonly reviewerActorId: string
    readonly approvedAt: string
    readonly supersedesMappingId: string | null
    readonly notesZh: string | null
    readonly updatedAt: string
  }): void {
    this.#database.driver
      .prepare(`
        UPDATE hospital_concept_mapping
        SET review_status = 'approved',
            reviewer_id = ?,
            reviewer_actor_id = ?,
            approved_at = ?,
            supersedes_mapping_id = ?,
            notes_zh = ?,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND mapping_id = ?
      `)
      .run(
        input.reviewerId,
        input.reviewerActorId,
        input.approvedAt,
        input.supersedesMappingId,
        input.notesZh,
        input.updatedAt,
        input.workspaceId,
        input.epoch,
        input.mappingId,
      )
  }

  markRejected(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly mappingId: string
    readonly reviewerId: string
    readonly reviewerActorId: string
    readonly rejectedAt: string
    readonly notesZh: string | null
    readonly updatedAt: string
  }): void {
    this.#database.driver
      .prepare(`
        UPDATE hospital_concept_mapping
        SET review_status = 'rejected',
            reviewer_id = ?,
            reviewer_actor_id = ?,
            rejected_at = ?,
            supersedes_mapping_id = NULL,
            notes_zh = ?,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND mapping_id = ?
      `)
      .run(
        input.reviewerId,
        input.reviewerActorId,
        input.rejectedAt,
        input.notesZh,
        input.updatedAt,
        input.workspaceId,
        input.epoch,
        input.mappingId,
      )
  }

  markDeprecated(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly mappingId: string
    readonly deprecatedAt: string
    readonly notesZh: string | null
    readonly updatedAt: string
  }): void {
    this.#database.driver
      .prepare(`
        UPDATE hospital_concept_mapping
        SET review_status = 'deprecated',
            deprecated_at = ?,
            notes_zh = ?,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND mapping_id = ?
      `)
      .run(
        input.deprecatedAt,
        input.notesZh,
        input.updatedAt,
        input.workspaceId,
        input.epoch,
        input.mappingId,
      )
  }
}
