import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

const rawRowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]))

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

/**
 * Infrastructure SQLite repository strictly scoped to 3 `'inpatient'`-owned tables:
 * `inpatient_record_revision`, `inpatient_record_review`, `inpatient_record_archive`.
 */
export class InpatientRecordRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  listRevisionRows(context: Scope, admissionId: string): Array<Record<string, string | number | null>> {
    return z.array(rawRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_record_revision WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY revision',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listReviewRows(context: Scope, admissionId: string): Array<Record<string, string | number | null>> {
    return z.array(rawRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_record_review WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY review_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listArchiveRows(context: Scope, admissionId: string): Array<Record<string, string | number | null>> {
    return z.array(rawRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_record_archive WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY archive_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  findLatestArchiveSummary(
    context: Scope,
    admissionId: string,
  ): { recorded_at: string; drg_result_json: string | null } | undefined {
    return z.object({
      recorded_at: z.string(),
      drg_result_json: z.string().nullable(),
    }).optional().parse(
      this.#database.driver.prepare(
        'SELECT recorded_at, drg_result_json FROM inpatient_record_archive WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY archive_id DESC LIMIT 1',
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  findLatestArchiveForDrg(
    context: Scope,
    admissionId: string,
  ): { drg_result_json: string | null; sources_hash: string; snapshot_json: string } | undefined {
    return z.object({
      drg_result_json: z.string().nullable(),
      sources_hash: z.string(),
      snapshot_json: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(
        'SELECT drg_result_json, sources_hash, snapshot_json FROM inpatient_record_archive WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY archive_id DESC LIMIT 1',
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  findLatestRevisionForDrg(
    context: Scope,
    admissionId: string,
  ): { revision: number; snapshot_json: string } | undefined {
    return z.object({
      revision: z.number(),
      snapshot_json: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(
        'SELECT revision, snapshot_json FROM inpatient_record_revision WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY revision DESC LIMIT 1',
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertRevision(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly revision: number
      readonly sourcesHash: string
      readonly snapshotJson: string
      readonly sourcesJson: string
      readonly actorId: string
      readonly practitionerRoleId: string | undefined
      readonly recordedAt: string
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_record_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.revision,
      input.sourcesHash,
      input.snapshotJson,
      input.sourcesJson,
      input.actorId,
      input.practitionerRoleId,
      input.recordedAt,
    )
  }

  insertReview(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly reviewId: string
      readonly revision: number
      readonly sourcesHash: string
      readonly outcome: 'approved' | 'returned'
      readonly reason: string | null
      readonly actorId: string
      readonly practitionerRoleId: string | undefined
      readonly recordedAt: string
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_record_review VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.reviewId,
      input.revision,
      input.sourcesHash,
      input.outcome,
      input.reason,
      input.actorId,
      input.practitionerRoleId,
      input.recordedAt,
    )
  }

  insertArchive(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly archiveId: string
      readonly revision: number
      readonly reviewId: string
      readonly sourcesHash: string
      readonly snapshotJson: string
      readonly actorId: string
      readonly practitionerRoleId: string | undefined
      readonly recordedAt: string
      readonly drgResultJson: string | null
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_record_archive VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.archiveId,
      input.revision,
      input.reviewId,
      input.sourcesHash,
      input.snapshotJson,
      input.actorId,
      input.practitionerRoleId,
      input.recordedAt,
      input.drgResultJson,
    )
  }
}
