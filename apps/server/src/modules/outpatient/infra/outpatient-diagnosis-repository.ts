import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import { diagnosisStateRowSchema } from '../domain/outpatient-rules.ts'

const diagnosisConfirmationRowSchema = z.object({
  confirmation_id: z.string().min(1),
  confirmed_at: z.iso.datetime({ offset: true }),
  confirmed_by_practitioner_role_id: z.string().min(1),
  provenance_id: z.string().min(1),
  revision_number: z.number().int().positive(),
  supersedes_confirmation_id: z.string().min(1).nullable(),
})

const diagnosisEntryRowSchema = z.object({
  catalog_item_id: z.string().min(1),
  coding_snapshot_json: z.string().min(1),
  condition_id: z.string().min(1),
  ordinal: z.number().int().positive(),
  role: z.enum(['primary', 'secondary']),
  verification_status: z.enum(['unconfirmed', 'provisional', 'confirmed', 'refuted']),
})

/**
 * Outpatient diagnosis draft state, confirmations, and entries repository.
 * Queries ONLY `'outpatient'`-owned tables:
 * `diagnosis_state`, `diagnosis_confirmation`, `diagnosis_entry`.
 */
export class OutpatientDiagnosisRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  findDiagnosisState(context: RepositoryContext, caseId: string) {
    return diagnosisStateRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT version, status, draft_json
        FROM diagnosis_state
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  insertDiagnosisState(
    context: RepositoryContext,
    input: {
      caseId: string
      version: number
      status: 'draft' | 'confirmed'
      draftJson: string | null
      updatedBy: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO diagnosis_state (
        workspace_id, epoch, case_id, version, status, draft_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.version,
      input.status,
      input.draftJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  updateDiagnosisStateOptimistic(
    context: RepositoryContext,
    input: {
      caseId: string
      currentVersion: number
      status: 'draft' | 'confirmed'
      draftJson: string | null
      updatedBy: string
      updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE diagnosis_state
      SET version = ?, status = ?, draft_json = ?, updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ?
    `).run(
      input.currentVersion + 1,
      input.status,
      input.draftJson,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.currentVersion,
    )
    return result.changes === 1
  }

  findLatestConfirmation(context: RepositoryContext, caseId: string) {
    return diagnosisConfirmationRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT confirmation_id, revision_number, supersedes_confirmation_id,
          provenance_id, confirmed_at, confirmed_by_practitioner_role_id
        FROM diagnosis_confirmation
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        ORDER BY revision_number DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  listConfirmations(context: RepositoryContext, caseId: string) {
    return z.array(diagnosisConfirmationRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT confirmation_id, revision_number, supersedes_confirmation_id,
          provenance_id, confirmed_at, confirmed_by_practitioner_role_id
        FROM diagnosis_confirmation
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        ORDER BY revision_number ASC
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  listEntriesForConfirmation(context: RepositoryContext, confirmationId: string) {
    return z.array(diagnosisEntryRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT condition_id, catalog_item_id, coding_snapshot_json, role, ordinal, verification_status
        FROM diagnosis_entry
        WHERE workspace_id = ? AND epoch = ? AND confirmation_id = ?
        ORDER BY ordinal
      `).all(context.workspaceId, context.epoch, confirmationId),
    )
  }

  hasConfirmedPrimaryDiagnosis(context: RepositoryContext, caseId: string, allowWorkingDiagnosis = false): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM diagnosis_confirmation AS confirmation
      JOIN diagnosis_entry AS entry
        ON entry.workspace_id = confirmation.workspace_id
       AND entry.epoch = confirmation.epoch
       AND entry.confirmation_id = confirmation.confirmation_id
      WHERE confirmation.workspace_id = ? AND confirmation.epoch = ? AND confirmation.case_id = ?
        AND confirmation.revision_number = (
          SELECT MAX(revision_number) FROM diagnosis_confirmation
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        )
        AND entry.role = 'primary'
        AND (entry.verification_status = 'confirmed' OR (? = 1 AND entry.verification_status <> 'refuted'))
      LIMIT 1
    `).get(
      context.workspaceId,
      context.epoch,
      caseId,
      context.workspaceId,
      context.epoch,
      caseId,
      allowWorkingDiagnosis ? 1 : 0,
    ) !== undefined
  }

  hasCurrentConfirmedCatalogItem(
    context: RepositoryContext,
    caseId: string,
    catalogItemId: string,
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM diagnosis_confirmation
      JOIN diagnosis_entry
        ON diagnosis_entry.workspace_id = diagnosis_confirmation.workspace_id
       AND diagnosis_entry.epoch = diagnosis_confirmation.epoch
       AND diagnosis_entry.confirmation_id = diagnosis_confirmation.confirmation_id
      WHERE diagnosis_confirmation.workspace_id = ? AND diagnosis_confirmation.epoch = ?
        AND diagnosis_confirmation.case_id = ?
        AND diagnosis_confirmation.revision_number = (
          SELECT MAX(current_confirmation.revision_number)
          FROM diagnosis_confirmation AS current_confirmation
          WHERE current_confirmation.workspace_id = diagnosis_confirmation.workspace_id
            AND current_confirmation.epoch = diagnosis_confirmation.epoch
            AND current_confirmation.case_id = diagnosis_confirmation.case_id
        )
        AND diagnosis_entry.catalog_item_id = ?
        AND diagnosis_entry.verification_status = 'confirmed'
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId, catalogItemId) !== undefined
  }

  updateDiagnosisStateConfirmOptimistic(
    context: RepositoryContext,
    input: {
      caseId: string
      currentVersion: number
      updatedBy: string
      updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE diagnosis_state
      SET version = ?, status = 'confirmed', draft_json = NULL, updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'draft' AND version = ?
    `).run(
      input.currentVersion + 1,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.currentVersion,
    )
    return result.changes === 1
  }

  insertConfirmation(
    context: RepositoryContext,
    input: {
      confirmationId: string
      caseId: string
      revisionNumber: number
      supersedesConfirmationId: string | null
      provenanceId: string
      confirmedByActorId: string
      confirmedByPractitionerRoleId: string
      confirmedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO diagnosis_confirmation (
        workspace_id, epoch, confirmation_id, case_id, revision_number,
        supersedes_confirmation_id, provenance_id,
        confirmed_by_actor_id, confirmed_by_practitioner_role_id, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.confirmationId,
      input.caseId,
      input.revisionNumber,
      input.supersedesConfirmationId,
      input.provenanceId,
      input.confirmedByActorId,
      input.confirmedByPractitionerRoleId,
      input.confirmedAt,
    )
  }

  insertDiagnosisEntry(
    context: RepositoryContext,
    input: {
      confirmationId: string
      conditionId: string
      catalogItemId: string
      codingSnapshotJson: string
      role: 'primary' | 'secondary'
      verificationStatus: 'unconfirmed' | 'provisional' | 'confirmed' | 'refuted'
      ordinal: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO diagnosis_entry (
        workspace_id, epoch, confirmation_id, ordinal,
        condition_id, catalog_item_id, coding_snapshot_json, role, verification_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.confirmationId,
      input.ordinal,
      input.conditionId,
      input.catalogItemId,
      input.codingSnapshotJson,
      input.role,
      input.verificationStatus,
    )
  }
}
