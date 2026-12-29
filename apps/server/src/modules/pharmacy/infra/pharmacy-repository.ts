import { prescriptionCategorySchema, type PrescriptionCategory } from '@clinmesh/contracts/his'
import {
  inpatientExecutionSchema,
  inpatientMedicationOrderSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import { medicationFrequencySchema, medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

const countRowSchema = z.object({ count: z.number().int().nonnegative() }).strict()

export const prescriptionDraftStateRowSchema = z.object({
  draft_json: z.string().nullable(),
  version: z.number().int().positive(),
})

export const noMedicationConclusionRowSchema = z.object({
  authored_at: z.string().datetime({ offset: true }),
  authored_by_actor_id: z.string().min(1),
  authored_by_practitioner_role_id: z.string().min(1),
  conclusion_id: z.string().min(1),
  version: z.number().int().positive(),
})

export const noMedicationConclusionHistoryRowSchema = noMedicationConclusionRowSchema.extend({
  withdrawal_id: z.string().min(1).nullable(),
  withdrawal_version: z.number().int().positive().nullable(),
  withdrawn_at: z.string().datetime({ offset: true }).nullable(),
  withdrawn_by_actor_id: z.string().min(1).nullable(),
  withdrawn_by_practitioner_role_id: z.string().min(1).nullable(),
})

export const prescriptionWithdrawalRowSchema = z.object({
  version: z.number().int().positive(),
  withdrawal_id: z.string().min(1),
  withdrawn_at: z.string().datetime({ offset: true }),
  withdrawn_by_actor_id: z.string().min(1),
  withdrawn_by_practitioner_role_id: z.string().min(1),
})

const prescriptionStatusRowSchema = z.enum(['dispensed', 'draft', 'paid', 'signed', 'withdrawn', 'returned'])
const prescriptionCategoryRowSchema = prescriptionCategorySchema

export const prescriptionWithdrawalLookupRowSchema = z.object({
  case_id: z.string().min(1),
  status: prescriptionStatusRowSchema,
  version: z.number().int().positive(),
  withdrawal_id: z.string().nullable(),
})

export const prescriptionReviewLookupRowSchema = z.object({
  authored_at: z.string(),
  authored_by: z.string(),
  batch_id: z.string().nullable(),
  batch_sequence: z.number().int().positive(),
  batch_total: z.number().int().positive(),
  case_id: z.string().min(1),
  prescription_category: prescriptionCategoryRowSchema,
  prescription_id: z.string().min(1),
  prescription_number: z.string().min(1),
  review_id: z.string().min(1).nullable(),
  review_note: z.string().nullable(),
  reviewed_at: z.string().nullable(),
  reviewed_by: z.string().nullable(),
  status: prescriptionStatusRowSchema,
  version: z.number().int().positive(),
  withdrawal_id: z.string().nullable(),
})

export const issuedPrescriptionRowSchema = z.object({
  authored_at: z.string().datetime({ offset: true }),
  authored_by_practitioner_role_id: z.string().min(1).nullable(),
  batch_id: z.string().min(1).nullable(),
  batch_sequence: z.number().int().positive(),
  batch_total: z.number().int().positive(),
  prescription_category: prescriptionCategoryRowSchema,
  prescription_id: z.string().min(1),
  prescription_number: z.string().min(1),
  status: z.enum(['dispensed', 'paid', 'signed', 'withdrawn', 'returned']),
  version: z.number().int().positive(),
})

export const casePrescriptionStatusRowSchema = z.object({
  prescription_id: z.string().min(1),
  prescription_category: prescriptionCategoryRowSchema,
  status: prescriptionStatusRowSchema,
  withdrawn: z.boolean(),
})

export const activeCasePrescriptionItemRowSchema = z.object({
  prescription_id: z.string().min(1),
  prescription_category: prescriptionCategoryRowSchema,
  medication_request_id: z.string().min(1),
  medication_id: z.string().min(1),
  medication_snapshot_json: z.string(),
  quantity: z.number().int().positive(),
  dose_text: z.string().min(1),
  frequency_code: z.string().min(1),
  route_code: medicationRouteSchema,
  course_days: z.number().int().positive(),
})

export const issuedPrescriptionItemRowSchema = z.object({
  course_days: z.number().int().positive(),
  dose_text: z.string().min(1),
  frequency_code: z.string().min(1),
  medication_id: z.string().min(1),
  medication_request_id: z.string().min(1),
  medication_snapshot_json: z.string(),
  quantity: z.number().int().positive(),
  route_code: medicationRouteSchema,
})

export const prescriptionQueueItemRowSchema = z.object({
  dispensed_quantity: z.number().int().nonnegative(),
  dose_text: z.string(),
  frequency_code: z.string(),
  medication_id: z.string(),
  medication_request_id: z.string(),
  quantity: z.number().int().positive(),
  route_code: z.string(),
})

export const inventoryLotRowSchema = z.object({
  expires_on: z.string(),
  location_id: z.string(),
  lot_id: z.string(),
  lot_number: z.string(),
  medication_id: z.string(),
  quantity_on_hand: z.number(),
  version: z.number(),
})

export const inpatientOrderRowSchema = z.object({
  order_id: z.string(),
  admission_id: z.string(),
  kind: z.enum(['medication', 'service']),
  duration: z.enum(['long', 'temporary']),
  catalog_item_id: z.string(),
  catalog_version: z.number(),
  display: z.string(),
  dose_text: z.string(),
  dose_quantity: z.number(),
  unit: z.string(),
  frequency_code: z.enum(['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE']),
  route_code: medicationRouteSchema.nullable(),
  price_fen: z.number(),
  state: inpatientMedicationOrderSchema.shape.state,
  version: z.number(),
  organization_id: z.string(),
  signed_at: z.string(),
  signed_by: z.string(),
  verified_at: z.string().nullable(),
  stopped_at: z.string().nullable(),
  coverage_json: z.string().nullable(),
})

export const inpatientExecutionRowSchema = z.object({
  execution_id: z.string(),
  order_id: z.string(),
  scheduled_for: z.string(),
  status: inpatientExecutionSchema.shape.status,
  version: z.number(),
  administration_id: z.string().nullable(),
  reason: z.string().nullable(),
})

export const inpatientDispenseRowSchema = z.object({
  dispense_id: z.string(),
  execution_id: z.string(),
  lot_id: z.string(),
  quantity: z.number(),
  dispensed_at: z.string(),
  dispensed_by: z.string(),
})

export type PrescriptionDraftStateRow = z.infer<typeof prescriptionDraftStateRowSchema>
export type NoMedicationConclusionRow = z.infer<typeof noMedicationConclusionRowSchema>
export type PrescriptionWithdrawalRow = z.infer<typeof prescriptionWithdrawalRowSchema>
export type PrescriptionWithdrawalLookupRow = z.infer<typeof prescriptionWithdrawalLookupRowSchema>
export type PrescriptionReviewLookupRow = z.infer<typeof prescriptionReviewLookupRowSchema>
export type IssuedPrescriptionRow = z.infer<typeof issuedPrescriptionRowSchema>
export type IssuedPrescriptionItemRow = z.infer<typeof issuedPrescriptionItemRowSchema>
export type PrescriptionQueueItemRow = z.infer<typeof prescriptionQueueItemRowSchema>
export type InventoryLotRow = z.infer<typeof inventoryLotRowSchema>
export type InpatientOrderRow = z.infer<typeof inpatientOrderRowSchema>
export type InpatientExecutionRow = z.infer<typeof inpatientExecutionRowSchema>
export type InpatientDispenseRow = z.infer<typeof inpatientDispenseRowSchema>

type ScopeContext = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

/**
 * Infrastructure SQLite repository for `pharmacy`-owned tables ONLY:
 * `dispense`, `inpatient_dispense`, `inpatient_execution`, `inpatient_order`,
 * `inpatient_order_verification`, `inpatient_postoperative_order`,
 * `inpatient_surgery_medication`, `inventory_lot`, `inventory_movement`,
 * `no_medication_conclusion`, `prescription`, `prescription_authorship`,
 * `prescription_draft_state`, `prescription_item`, `prescription_review`,
 * `prescription_withdrawal`.
 */
export class PharmacyRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  // ── Prescription drafts & no-medication conclusions ─────────────────────────

  findPrescriptionDraftState(context: ScopeContext, caseId: string): PrescriptionDraftStateRow | undefined {
    return prescriptionDraftStateRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT version, draft_json FROM prescription_draft_state
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  insertPrescriptionDraftState(
    context: ScopeContext,
    input: {
      readonly caseId: string
      readonly version: number
      readonly draftJson: string | null
      readonly updatedBy: string
      readonly updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO prescription_draft_state (
        workspace_id, epoch, case_id, version, draft_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.version,
      input.draftJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  updatePrescriptionDraftStateOptimistic(
    context: ScopeContext,
    input: {
      readonly caseId: string
      readonly expectedVersion: number
      readonly nextVersion: number
      readonly draftJson: string | null
      readonly updatedBy: string
      readonly updatedAt: string
      readonly requireNonNullDraft?: boolean
    },
  ): boolean {
    const nonNullClause = input.requireNonNullDraft === true ? 'AND draft_json IS NOT NULL' : ''
    const result = this.#database.driver.prepare(`
      UPDATE prescription_draft_state
      SET version = ?, draft_json = ?, updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ? ${nonNullClause}
    `).run(
      input.nextVersion,
      input.draftJson,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.expectedVersion,
    )
    return result.changes === 1
  }

  hasNoMedicationConclusion(context: ScopeContext, caseId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present
      FROM no_medication_conclusion AS conclusion
      LEFT JOIN no_medication_conclusion_withdrawal AS withdrawal
        ON withdrawal.workspace_id = conclusion.workspace_id
       AND withdrawal.epoch = conclusion.epoch
       AND withdrawal.conclusion_id = conclusion.conclusion_id
      WHERE conclusion.workspace_id = ? AND conclusion.epoch = ?
        AND conclusion.case_id = ?
        AND withdrawal.withdrawal_id IS NULL
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId) !== undefined
  }

  findNoMedicationConclusion(context: ScopeContext, caseId: string): NoMedicationConclusionRow | undefined {
    return noMedicationConclusionRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT conclusion.conclusion_id, conclusion.version, conclusion.authored_by_actor_id,
          conclusion.authored_by_practitioner_role_id, conclusion.authored_at
        FROM no_medication_conclusion AS conclusion
        LEFT JOIN no_medication_conclusion_withdrawal AS withdrawal
          ON withdrawal.workspace_id = conclusion.workspace_id
         AND withdrawal.epoch = conclusion.epoch
         AND withdrawal.conclusion_id = conclusion.conclusion_id
        WHERE conclusion.workspace_id = ? AND conclusion.epoch = ?
          AND conclusion.case_id = ?
          AND withdrawal.withdrawal_id IS NULL
        ORDER BY conclusion.authored_at DESC, conclusion.rowid DESC
        LIMIT 1
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  listNoMedicationConclusionsByCase(context: ScopeContext, caseId: string) {
    return z.array(noMedicationConclusionHistoryRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT conclusion.conclusion_id, conclusion.version, conclusion.authored_by_actor_id,
          conclusion.authored_by_practitioner_role_id, conclusion.authored_at,
          withdrawal.withdrawal_id, withdrawal.version AS withdrawal_version,
          withdrawal.withdrawn_at, withdrawal.withdrawn_by_actor_id,
          withdrawal.withdrawn_by_practitioner_role_id
        FROM no_medication_conclusion AS conclusion
        LEFT JOIN no_medication_conclusion_withdrawal AS withdrawal
          ON withdrawal.workspace_id = conclusion.workspace_id
         AND withdrawal.epoch = conclusion.epoch
         AND withdrawal.conclusion_id = conclusion.conclusion_id
        WHERE conclusion.workspace_id = ? AND conclusion.epoch = ?
          AND conclusion.case_id = ?
        ORDER BY CASE WHEN withdrawal.withdrawal_id IS NULL THEN 0 ELSE 1 END,
          conclusion.authored_at DESC,
          conclusion.rowid DESC
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  insertNoMedicationConclusion(
    context: ScopeContext,
    input: {
      readonly conclusionId: string
      readonly caseId: string
      readonly authoredByActorId: string
      readonly authoredByPractitionerRoleId: string
      readonly authoredAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO no_medication_conclusion (
        workspace_id, epoch, conclusion_id, case_id, version,
        authored_by_actor_id, authored_by_practitioner_role_id, authored_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.conclusionId,
      input.caseId,
      input.authoredByActorId,
      input.authoredByPractitionerRoleId,
      input.authoredAt,
    )
  }

  insertNoMedicationConclusionWithdrawal(
    context: ScopeContext,
    input: {
      readonly withdrawalId: string
      readonly conclusionId: string
      readonly withdrawnByActorId: string
      readonly withdrawnByPractitionerRoleId: string
      readonly withdrawnAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO no_medication_conclusion_withdrawal (
        workspace_id, epoch, withdrawal_id, conclusion_id, version,
        withdrawn_by_actor_id, withdrawn_by_practitioner_role_id, withdrawn_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.withdrawalId,
      input.conclusionId,
      input.withdrawnByActorId,
      input.withdrawnByPractitionerRoleId,
      input.withdrawnAt,
    )
  }

  bumpNoMedicationConclusionVersionForWithdrawal(
    context: ScopeContext,
    conclusionId: string,
    expectedVersion: number,
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE no_medication_conclusion
      SET version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND conclusion_id = ? AND version = ?
    `).run(context.workspaceId, context.epoch, conclusionId, expectedVersion)
    return result.changes === 1
  }

  // ── Outpatient prescriptions, items, reviews, withdrawals & dispenses ───────

  hasPrescriptionForCase(context: ScopeContext, caseId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present FROM prescription
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId) !== undefined
  }

  hasActivePrescriptionForCase(context: ScopeContext, caseId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present
      FROM prescription
      LEFT JOIN prescription_withdrawal AS withdrawal
        ON withdrawal.workspace_id = prescription.workspace_id
       AND withdrawal.epoch = prescription.epoch
       AND withdrawal.prescription_id = prescription.prescription_id
      WHERE prescription.workspace_id = ? AND prescription.epoch = ?
        AND prescription.case_id = ?
        AND prescription.status NOT IN ('draft', 'withdrawn', 'returned')
        AND withdrawal.withdrawal_id IS NULL
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId) !== undefined
  }

  listCasePrescriptionStatuses(context: ScopeContext, caseId: string): Array<z.infer<typeof casePrescriptionStatusRowSchema>> {
    return z.array(z.object({
      prescription_id: z.string().min(1),
      prescription_category: prescriptionCategoryRowSchema,
      status: prescriptionStatusRowSchema,
      withdrawal_id: z.string().nullable(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT prescription.prescription_id, prescription.prescription_category,
          prescription.status, withdrawal.withdrawal_id
        FROM prescription
        LEFT JOIN prescription_withdrawal AS withdrawal
          ON withdrawal.workspace_id = prescription.workspace_id
         AND withdrawal.epoch = prescription.epoch
         AND withdrawal.prescription_id = prescription.prescription_id
        WHERE prescription.workspace_id = ? AND prescription.epoch = ?
          AND prescription.case_id = ?
        ORDER BY prescription.authored_at ASC, prescription.batch_sequence ASC, prescription.prescription_id ASC
      `).all(context.workspaceId, context.epoch, caseId),
    ).map(row => ({
      prescription_id: row.prescription_id,
      prescription_category: row.prescription_category,
      status: row.withdrawal_id !== null ? 'withdrawn' as const : row.status,
      withdrawn: row.withdrawal_id !== null,
    }))
  }

  listActiveCasePrescriptionItems(
    context: ScopeContext,
    caseId: string,
  ): Array<z.infer<typeof activeCasePrescriptionItemRowSchema>> {
    return z.array(activeCasePrescriptionItemRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT prescription.prescription_id, prescription.prescription_category,
          item.medication_request_id, item.medication_id, item.medication_snapshot_json,
          item.quantity, item.dose_text, item.frequency_code, item.route_code, item.course_days
        FROM prescription
        JOIN prescription_item AS item
          ON item.workspace_id = prescription.workspace_id
         AND item.epoch = prescription.epoch
         AND item.prescription_id = prescription.prescription_id
        LEFT JOIN prescription_withdrawal AS withdrawal
          ON withdrawal.workspace_id = prescription.workspace_id
         AND withdrawal.epoch = prescription.epoch
         AND withdrawal.prescription_id = prescription.prescription_id
        WHERE prescription.workspace_id = ? AND prescription.epoch = ?
          AND prescription.case_id = ?
          AND prescription.status NOT IN ('draft', 'withdrawn', 'returned')
          AND withdrawal.withdrawal_id IS NULL
        ORDER BY prescription.authored_at ASC, prescription.batch_sequence ASC, item.medication_request_id ASC
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  countPrescriptions(context: ScopeContext): number {
    return countRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM prescription WHERE workspace_id = ? AND epoch = ?
      `).get(context.workspaceId, context.epoch),
    ).count
  }

  insertPrescription(
    context: ScopeContext,
    input: {
      readonly prescriptionId: string
      readonly caseId: string
      readonly prescriptionNumber: string
      readonly prescriptionCategory?: PrescriptionCategory | undefined
      readonly batchId?: string | undefined
      readonly batchSequence?: number | undefined
      readonly batchTotal?: number | undefined
      readonly authoredBy: string
      readonly authoredByPractitionerRoleId: string
      readonly authoredAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number,
        prescription_category, batch_id, batch_sequence, batch_total,
        status, version, authored_by, authored_at, signed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'signed', 1, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.prescriptionId,
      input.caseId,
      input.prescriptionNumber,
      input.prescriptionCategory ?? 'western-or-patent',
      input.batchId ?? input.prescriptionId,
      input.batchSequence ?? 1,
      input.batchTotal ?? 1,
      input.authoredBy,
      input.authoredAt,
      input.authoredAt,
    )
    this.#database.driver.prepare(`
      INSERT INTO prescription_authorship (
        workspace_id, epoch, prescription_id,
        authored_by_actor_id, authored_by_practitioner_role_id
      ) VALUES (?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.prescriptionId,
      input.authoredBy,
      input.authoredByPractitionerRoleId,
    )
  }

  insertPrescriptionItem(
    context: ScopeContext,
    input: {
      readonly prescriptionId: string
      readonly medicationRequestId: string
      readonly medicationId: string
      readonly medicationSnapshotJson: string
      readonly quantity: number
      readonly doseText: string
      readonly frequencyCode: string
      readonly routeCode: string
      readonly courseDays: number
      readonly unitPriceFen: number
      readonly coverageJson: string | null
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO prescription_item (
        workspace_id, epoch, prescription_id, medication_request_id,
        medication_id, medication_snapshot_json, quantity, dose_text,
        frequency_code, route_code, course_days, unit_price_fen, coverage_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.prescriptionId,
      input.medicationRequestId,
      input.medicationId,
      input.medicationSnapshotJson,
      input.quantity,
      input.doseText,
      input.frequencyCode,
      input.routeCode,
      input.courseDays,
      input.unitPriceFen,
      input.coverageJson,
    )
  }

  findPrescriptionCaseId(
    context: ScopeContext,
    resourceId: string,
    resourceKind: 'Prescription' | 'PrescriptionReview' | 'MedicationRequest' = 'Prescription',
  ): string | undefined {
    const sql = {
      Prescription: 'SELECT case_id FROM prescription WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?',
      PrescriptionReview: `
        SELECT case_id FROM prescription JOIN prescription_review USING (workspace_id, epoch, prescription_id)
        WHERE workspace_id = ? AND epoch = ? AND review_id = ?`,
      MedicationRequest: `
        SELECT case_id FROM prescription JOIN prescription_item USING (workspace_id, epoch, prescription_id)
        WHERE workspace_id = ? AND epoch = ? AND medication_request_id = ?`,
    }[resourceKind]
    return z.object({ case_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(sql).get(context.workspaceId, context.epoch, resourceId),
    )?.case_id
  }

  findPrescriptionForWithdrawal(
    context: ScopeContext,
    prescriptionId: string,
  ): PrescriptionWithdrawalLookupRow | undefined {
    return prescriptionWithdrawalLookupRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT prescription.case_id, prescription.version, prescription.status,
          withdrawal.withdrawal_id
        FROM prescription
        LEFT JOIN prescription_withdrawal AS withdrawal
          ON withdrawal.workspace_id = prescription.workspace_id
         AND withdrawal.epoch = prescription.epoch
         AND withdrawal.prescription_id = prescription.prescription_id
        WHERE prescription.workspace_id = ? AND prescription.epoch = ?
          AND prescription.prescription_id = ?
      `).get(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  findPrescriptionWithReviewAndWithdrawal(
    context: ScopeContext,
    prescriptionId: string,
  ): PrescriptionReviewLookupRow | undefined {
    return prescriptionReviewLookupRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT prescription.prescription_id, prescription.prescription_number,
          prescription.prescription_category, prescription.batch_id,
          prescription.batch_sequence, prescription.batch_total,
          prescription.case_id, prescription.version, prescription.status,
          prescription.authored_by, prescription.authored_at,
          review.review_id, review.note AS review_note,
          review.reviewed_at, review.reviewed_by,
          withdrawal.withdrawal_id
        FROM prescription
        LEFT JOIN prescription_review AS review
          ON review.workspace_id = prescription.workspace_id
         AND review.epoch = prescription.epoch
         AND review.prescription_id = prescription.prescription_id
        LEFT JOIN prescription_withdrawal AS withdrawal
          ON withdrawal.workspace_id = prescription.workspace_id
         AND withdrawal.epoch = prescription.epoch
         AND withdrawal.prescription_id = prescription.prescription_id
        WHERE prescription.workspace_id = ? AND prescription.epoch = ?
          AND prescription.prescription_id = ?
      `).get(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  listNonWithdrawnPrescriptionsByStatus(
    context: ScopeContext,
    status: 'signed' | 'paid' | 'dispensed',
  ): PrescriptionReviewLookupRow[] {
    return this.listNonWithdrawnPrescriptionsByStatuses(context, [status])
  }

  listNonWithdrawnPrescriptionsByStatuses(
    context: ScopeContext,
    statuses: readonly ('signed' | 'paid' | 'dispensed')[],
  ): PrescriptionReviewLookupRow[] {
    if (statuses.length === 0) return []
    return z.array(prescriptionReviewLookupRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT prescription.prescription_id, prescription.prescription_number,
          prescription.prescription_category, prescription.batch_id,
          prescription.batch_sequence, prescription.batch_total,
          prescription.case_id, prescription.version, prescription.status,
          prescription.authored_by, prescription.authored_at,
          review.review_id, review.note AS review_note,
          review.reviewed_at, review.reviewed_by,
          NULL AS withdrawal_id
        FROM prescription
        LEFT JOIN prescription_review AS review
          ON review.workspace_id = prescription.workspace_id
         AND review.epoch = prescription.epoch
         AND review.prescription_id = prescription.prescription_id
        WHERE prescription.workspace_id = ? AND prescription.epoch = ?
          AND prescription.status IN (${statuses.map(() => '?').join(',')})
          AND prescription.prescription_category != 'external'
          AND NOT EXISTS (
            SELECT 1 FROM prescription_withdrawal AS withdrawal
            WHERE withdrawal.workspace_id = prescription.workspace_id
              AND withdrawal.epoch = prescription.epoch
              AND withdrawal.prescription_id = prescription.prescription_id
          )
        ORDER BY prescription.authored_at ASC, prescription.batch_sequence ASC, prescription.prescription_id ASC
      `).all(context.workspaceId, context.epoch, ...statuses),
    )
  }

  listIssuedPrescriptionsByCase(context: ScopeContext, caseId: string): IssuedPrescriptionRow[] {
    return z.array(issuedPrescriptionRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT prescription.prescription_id, prescription.prescription_number,
          prescription.prescription_category, prescription.batch_id,
          prescription.batch_sequence, prescription.batch_total,
          prescription.status, prescription.version, prescription.authored_at,
          authorship.authored_by_practitioner_role_id
        FROM prescription
        LEFT JOIN prescription_authorship AS authorship
          ON authorship.workspace_id = prescription.workspace_id
         AND authorship.epoch = prescription.epoch
         AND authorship.prescription_id = prescription.prescription_id
        WHERE prescription.workspace_id = ? AND prescription.epoch = ?
          AND prescription.case_id = ? AND prescription.status != 'draft'
        ORDER BY prescription.status IN ('withdrawn', 'returned'),
          prescription.authored_at DESC,
          prescription.batch_sequence ASC,
          prescription.prescription_id ASC
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  listIssuedPrescriptionItems(context: ScopeContext, prescriptionId: string): IssuedPrescriptionItemRow[] {
    return z.array(issuedPrescriptionItemRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT medication_request_id, medication_id, medication_snapshot_json, quantity, dose_text,
          frequency_code, route_code, course_days
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        ORDER BY medication_request_id
      `).all(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  listPrescriptionItemsForQueue(context: ScopeContext, prescriptionId: string): PrescriptionQueueItemRow[] {
    return z.array(prescriptionQueueItemRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT medication_request_id, medication_id, quantity, dispensed_quantity,
          dose_text, frequency_code, route_code
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        ORDER BY medication_request_id
      `).all(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  listPrescriptionItemDispensingState(
    context: ScopeContext,
    prescriptionId: string,
  ): Array<{
    dispensed_quantity: number
    medication_id: string
    medication_request_id: string
    quantity: number
  }> {
    return z.array(z.object({
      dispensed_quantity: z.number().int().nonnegative(),
      medication_id: z.string().min(1),
      medication_request_id: z.string().min(1),
      quantity: z.number().int().positive(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT medication_request_id, medication_id, quantity, dispensed_quantity
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        ORDER BY medication_request_id
      `).all(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  listPrescriptionMedicationRequestIds(context: ScopeContext, prescriptionId: string): string[] {
    return z.array(z.object({ medication_request_id: z.string().min(1) })).parse(
      this.#database.driver.prepare(`
        SELECT medication_request_id FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        ORDER BY medication_request_id
      `).all(context.workspaceId, context.epoch, prescriptionId),
    ).map(row => row.medication_request_id)
  }

  hasPrescriptionDispensedQuantity(context: ScopeContext, prescriptionId: string): boolean {
    const row = countRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
          AND dispensed_quantity > 0
      `).get(context.workspaceId, context.epoch, prescriptionId),
    )
    return row.count > 0
  }

  incrementPrescriptionItemDispensed(
    context: ScopeContext,
    prescriptionId: string,
    medicationRequestId: string,
    quantity: number,
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE prescription_item
      SET dispensed_quantity = dispensed_quantity + ?
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        AND medication_request_id = ?
        AND dispensed_quantity + ? <= quantity
    `).run(
      quantity,
      context.workspaceId,
      context.epoch,
      prescriptionId,
      medicationRequestId,
      quantity,
    )
    return result.changes === 1
  }

  countIncompletePrescriptionItems(context: ScopeContext, prescriptionId: string): number {
    return countRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
          AND dispensed_quantity < quantity
      `).get(context.workspaceId, context.epoch, prescriptionId),
    ).count
  }

  findPrescriptionWithdrawal(context: ScopeContext, prescriptionId: string): PrescriptionWithdrawalRow | undefined {
    return prescriptionWithdrawalRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT withdrawal_id, version, withdrawn_by_actor_id,
          withdrawn_by_practitioner_role_id, withdrawn_at
        FROM prescription_withdrawal
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
      `).get(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  insertPrescriptionWithdrawal(
    context: ScopeContext,
    input: {
      readonly withdrawalId: string
      readonly prescriptionId: string
      readonly withdrawnByActorId: string
      readonly withdrawnByPractitionerRoleId: string
      readonly withdrawnAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO prescription_withdrawal (
        workspace_id, epoch, withdrawal_id, prescription_id, version,
        withdrawn_by_actor_id, withdrawn_by_practitioner_role_id, withdrawn_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.withdrawalId,
      input.prescriptionId,
      input.withdrawnByActorId,
      input.withdrawnByPractitionerRoleId,
      input.withdrawnAt,
    )
  }

  bumpPrescriptionVersionForWithdrawal(
    context: ScopeContext,
    prescriptionId: string,
    expectedVersion: number,
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE prescription SET status = 'withdrawn', version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        AND status IN ('signed', 'paid') AND version = ?
    `).run(context.workspaceId, context.epoch, prescriptionId, expectedVersion)
    return result.changes === 1
  }

  insertPrescriptionReview(
    context: ScopeContext,
    input: {
      readonly reviewId: string
      readonly prescriptionId: string
      readonly note: string
      readonly reviewedBy: string
      readonly reviewedAt: string
      readonly status?: 'approved' | 'returned'
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO prescription_review (
        workspace_id, epoch, review_id, prescription_id, status,
        note, reviewed_by, reviewed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.reviewId,
      input.prescriptionId,
      input.status ?? 'approved',
      input.note,
      input.reviewedBy,
      input.reviewedAt,
    )
  }

  markPrescriptionReturned(context: ScopeContext, prescriptionId: string, expectedVersion: number): void {
    const result = this.#database.driver.prepare(`
      UPDATE prescription SET status = 'returned', version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ? AND version = ? AND status IN ('signed', 'paid')
    `).run(context.workspaceId, context.epoch, prescriptionId, expectedVersion)
    if (result.changes !== 1) throw new Error('Prescription return version conflict')
  }

  bumpPaidPrescriptionVersion(
    context: ScopeContext,
    prescriptionId: string,
    expectedVersion: number,
    expectedStatus: 'paid' | 'signed' = 'paid',
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE prescription SET version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        AND status = ? AND version = ?
    `).run(context.workspaceId, context.epoch, prescriptionId, expectedStatus, expectedVersion)
    return result.changes === 1
  }

  updatePaidPrescriptionStatus(
    context: ScopeContext,
    prescriptionId: string,
    nextStatus: 'paid' | 'signed' | 'dispensed',
    expectedVersion: number,
    expectedStatus: 'paid' | 'signed' = 'paid',
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE prescription SET status = ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        AND status = ? AND version = ?
    `).run(nextStatus, context.workspaceId, context.epoch, prescriptionId, expectedStatus, expectedVersion)
    return result.changes === 1
  }

  markPrescriptionPaid(context: ScopeContext, prescriptionId: string): void {
    this.#database.driver.prepare(`
      UPDATE prescription SET status = 'paid', version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ? AND status = 'signed'
    `).run(context.workspaceId, context.epoch, prescriptionId)
  }

  insertOutpatientDispense(
    context: ScopeContext,
    input: {
      readonly dispenseId: string
      readonly prescriptionId: string
      readonly medicationDispenseId: string
      readonly dispensedBy: string
      readonly dispensedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO dispense (
        workspace_id, epoch, dispense_id, prescription_id,
        medication_dispense_id, status, dispensed_by, dispensed_at
      ) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.dispenseId,
      input.prescriptionId,
      input.medicationDispenseId,
      input.dispensedBy,
      input.dispensedAt,
    )
  }

  // ── Shared Pharmacy Inventory ───────────────────────────────────────────────

  listAvailableInventoryLots(
    context: ScopeContext,
    medicationId: string,
    locationId: string,
    minExpiresOn: string,
  ): InventoryLotRow[] {
    return z.array(inventoryLotRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT lot_id, medication_id, location_id, lot_number, expires_on, quantity_on_hand, version
        FROM inventory_lot
        WHERE workspace_id = ? AND epoch = ? AND medication_id = ?
          AND location_id = ? AND expires_on >= ? AND quantity_on_hand > 0
        ORDER BY expires_on, lot_id
      `).all(context.workspaceId, context.epoch, medicationId, locationId, minExpiresOn),
    )
  }

  findInventoryLot(context: ScopeContext, lotId: string): InventoryLotRow | undefined {
    return inventoryLotRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT lot_id, medication_id, location_id, lot_number, expires_on,
          quantity_on_hand, version
        FROM inventory_lot
        WHERE workspace_id = ? AND epoch = ? AND lot_id = ?
      `).get(context.workspaceId, context.epoch, lotId),
    )
  }

  decrementInventoryLotOptimistic(
    context: ScopeContext,
    input: {
      readonly lotId: string
      readonly locationId: string
      readonly medicationId?: string | undefined
      readonly expectedVersion: number
      readonly quantity: number
      readonly minExpiresOn: string
    },
  ): boolean {
    if (input.medicationId !== undefined) {
      const result = this.#database.driver.prepare(`
        UPDATE inventory_lot
        SET quantity_on_hand = quantity_on_hand - ?, version = version + 1
        WHERE workspace_id = ? AND epoch = ? AND lot_id = ? AND medication_id = ?
          AND location_id = ? AND version = ? AND quantity_on_hand >= ? AND expires_on >= ?
      `).run(
        input.quantity,
        context.workspaceId,
        context.epoch,
        input.lotId,
        input.medicationId,
        input.locationId,
        input.expectedVersion,
        input.quantity,
        input.minExpiresOn,
      )
      return result.changes === 1
    }
    const result = this.#database.driver.prepare(`
      UPDATE inventory_lot
      SET quantity_on_hand = quantity_on_hand - ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND lot_id = ?
        AND location_id = ? AND version = ? AND quantity_on_hand >= ? AND expires_on >= ?
    `).run(
      input.quantity,
      context.workspaceId,
      context.epoch,
      input.lotId,
      input.locationId,
      input.expectedVersion,
      input.quantity,
      input.minExpiresOn,
    )
    return result.changes === 1
  }

  insertOutpatientInventoryMovement(
    context: ScopeContext,
    input: {
      readonly movementId: string
      readonly prescriptionId: string
      readonly lotId: string
      readonly quantity: number
      readonly occurredAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inventory_movement (
        workspace_id, epoch, movement_id, prescription_id, lot_id,
        quantity, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.movementId,
      input.prescriptionId,
      input.lotId,
      input.quantity,
      input.occurredAt,
    )
  }

  insertInpatientInventoryMovement(
    context: ScopeContext,
    input: {
      readonly movementId: string
      readonly inpatientDispenseId: string
      readonly lotId: string
      readonly quantity: number
      readonly occurredAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inventory_movement (
        workspace_id, epoch, movement_id, inpatient_dispense_id, lot_id, quantity, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.movementId,
      input.inpatientDispenseId,
      input.lotId,
      input.quantity,
      input.occurredAt,
    )
  }

  // ── Inpatient orders, verifications, postoperative links, executions, dispenses ─

  listInpatientOrders(
    context: ScopeContext,
    admissionId: string,
    medicationOnly = false,
  ): InpatientOrderRow[] {
    const kindClause = medicationOnly ? "AND kind = 'medication'" : ''
    return z.array(inpatientOrderRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT * FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ${kindClause}
        ORDER BY julianday(signed_at), order_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listVerifiedInpatientOrders(context: ScopeContext): InpatientOrderRow[] {
    return z.array(inpatientOrderRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT * FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND state = 'verified'
      `).all(context.workspaceId, context.epoch),
    )
  }

  listAdmissionIdsWithMedicationOrders(context: ScopeContext): string[] {
    return z.array(z.object({ admission_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT admission_id FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
      `).all(context.workspaceId, context.epoch),
    ).map(row => row.admission_id)
  }

  findInpatientOrder(
    context: ScopeContext,
    admissionId: string,
    orderId: string,
  ): InpatientOrderRow | undefined {
    return inpatientOrderRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT * FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND order_id = ?
      `).get(context.workspaceId, context.epoch, admissionId, orderId),
    )
  }

  findPostoperativeOrderSurgeryExecutionId(
    context: ScopeContext,
    orderId: string,
  ): string | undefined {
    return z.object({ surgery_execution_id: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT surgery_execution_id FROM inpatient_postoperative_order
        WHERE workspace_id = ? AND epoch = ? AND order_id = ?
      `).get(context.workspaceId, context.epoch, orderId),
    )?.surgery_execution_id
  }

  listAutoStoppableLongTermOrders(
    context: ScopeContext,
    admissionId: string,
    excludedSurgeryExecutionIds: readonly string[],
  ): InpatientOrderRow[] {
    if (excludedSurgeryExecutionIds.length === 0) {
      return z.array(inpatientOrderRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT o.* FROM inpatient_order o
          WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ?
            AND o.duration = 'long' AND o.state IN ('signed', 'verified')
          ORDER BY julianday(o.signed_at), o.order_id
        `).all(context.workspaceId, context.epoch, admissionId),
      )
    }
    const placeholders = excludedSurgeryExecutionIds.map(() => '?').join(', ')
    return z.array(inpatientOrderRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT o.* FROM inpatient_order o
        WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ?
          AND o.duration = 'long' AND o.state IN ('signed', 'verified')
          AND NOT EXISTS (
            SELECT 1
            FROM inpatient_postoperative_order po
            WHERE po.workspace_id = o.workspace_id
              AND po.epoch = o.epoch
              AND po.order_id = o.order_id
              AND po.surgery_execution_id IN (${placeholders})
          )
        ORDER BY julianday(o.signed_at), o.order_id
      `).all(context.workspaceId, context.epoch, admissionId, ...excludedSurgeryExecutionIds),
    )
  }

  insertInpatientOrder(
    context: ScopeContext,
    input: {
      readonly orderId: string
      readonly admissionId: string
      readonly kind: 'medication' | 'service'
      readonly duration: 'long' | 'temporary'
      readonly catalogItemId: string
      readonly catalogVersion: number
      readonly display: string
      readonly doseText: string
      readonly doseQuantity: number
      readonly unit: string
      readonly frequencyCode: 'QD' | 'BID' | 'TID' | 'QN' | 'PRN' | 'ONCE'
      readonly routeCode: string | null
      readonly priceFen: number
      readonly organizationId: string
      readonly signedAt: string
      readonly signedBy: string
      readonly coverageJson: string
      readonly surgeryExecutionId?: string | undefined
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_order (
        workspace_id, epoch, order_id, admission_id, kind, duration,
        catalog_item_id, catalog_version, display, dose_text, dose_quantity,
        unit, frequency_code, route_code, price_fen, state, organization_id,
        signed_at, signed_by, coverage_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'signed', ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.orderId,
      input.admissionId,
      input.kind,
      input.duration,
      input.catalogItemId,
      input.catalogVersion,
      input.display,
      input.doseText,
      input.doseQuantity,
      input.unit,
      input.frequencyCode,
      input.routeCode,
      input.priceFen,
      input.organizationId,
      input.signedAt,
      input.signedBy,
      input.coverageJson,
    )
    if (input.surgeryExecutionId !== undefined) {
      this.#database.driver.prepare(`
        INSERT INTO inpatient_postoperative_order (
          workspace_id, epoch, admission_id, order_id, surgery_execution_id
        ) VALUES (?, ?, ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        input.admissionId,
        input.orderId,
        input.surgeryExecutionId,
      )
    }
  }

  markInpatientOrderStopRequestedOptimistic(
    context: ScopeContext,
    orderId: string,
    expectedVersion: number,
    stoppedAt: string,
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE inpatient_order
      SET state = 'stop-requested', version = version + 1, stopped_at = ?
      WHERE workspace_id = ? AND epoch = ? AND order_id = ?
        AND version = ? AND state IN ('signed', 'verified')
    `).run(stoppedAt, context.workspaceId, context.epoch, orderId, expectedVersion)
    return result.changes === 1
  }

  applyInpatientOrderVerification(
    context: ScopeContext,
    input: {
      readonly orderId: string
      readonly action: 'verify' | 'verify-stop'
      readonly nextState: 'verified' | 'stopped'
      readonly expectedVersion: number
      readonly actorId: string
      readonly practitionerRoleId: string | undefined
      readonly verifiedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_order
      SET state = ?, version = version + 1,
        verified_at = CASE WHEN ? = 'verify' THEN ? ELSE verified_at END
      WHERE workspace_id = ? AND epoch = ? AND order_id = ? AND version = ?
    `).run(
      input.nextState,
      input.action,
      input.verifiedAt,
      context.workspaceId,
      context.epoch,
      input.orderId,
      input.expectedVersion,
    )
    this.#database.driver.prepare(`
      INSERT INTO inpatient_order_verification (
        workspace_id, epoch, order_id, kind, order_version,
        actor_id, practitioner_role_id, virtual_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.orderId,
      input.action,
      input.expectedVersion,
      input.actorId,
      input.practitionerRoleId,
      input.verifiedAt,
    )
  }

  markInpatientOrderReturned(context: ScopeContext, input: {
    readonly orderId: string
    readonly expectedVersion: number
    readonly kind: 'return' | 'dispense-return'
    readonly actorId: string
    readonly practitionerRoleId: string
    readonly returnedAt: string
    readonly reason: string
  }): void {
    const result = this.#database.driver.prepare(`UPDATE inpatient_order SET state = 'returned', version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND order_id = ? AND version = ? AND state = ?`)
      .run(context.workspaceId, context.epoch, input.orderId, input.expectedVersion, input.kind === 'return' ? 'signed' : 'verified')
    if (result.changes !== 1) throw new Error('Inpatient order return version conflict')
    this.#database.driver.prepare(`INSERT INTO inpatient_order_verification (workspace_id, epoch, order_id, kind, order_version,
      actor_id, practitioner_role_id, virtual_time, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(context.workspaceId, context.epoch, input.orderId, input.kind, input.expectedVersion, input.actorId,
        input.practitionerRoleId, input.returnedAt, input.reason)
  }

  markInpatientOrderCompleted(context: ScopeContext, orderId: string): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_order SET state = 'completed', version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND order_id = ?
    `).run(context.workspaceId, context.epoch, orderId)
  }

  listInpatientExecutions(
    context: ScopeContext,
    admissionId: string,
    medicationOnly = false,
  ): InpatientExecutionRow[] {
    const kindClause = medicationOnly ? "AND o.kind = 'medication'" : ''
    return z.array(inpatientExecutionRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT e.* FROM inpatient_execution e
        JOIN inpatient_order o
          ON o.workspace_id = e.workspace_id
         AND o.epoch = e.epoch
         AND o.order_id = e.order_id
        WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ? ${kindClause}
        ORDER BY julianday(e.scheduled_for), e.execution_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listPendingOrDispensedExecutionsForOrder(
    context: ScopeContext,
    orderId: string,
  ): InpatientExecutionRow[] {
    return z.array(inpatientExecutionRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT * FROM inpatient_execution
        WHERE workspace_id = ? AND epoch = ? AND order_id = ?
          AND status IN ('pending', 'dispensed')
      `).all(context.workspaceId, context.epoch, orderId),
    )
  }

  findInpatientExecution(
    context: ScopeContext,
    admissionId: string,
    executionId: string,
  ): InpatientExecutionRow | undefined {
    return inpatientExecutionRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT e.* FROM inpatient_execution e
        JOIN inpatient_order o
          ON o.workspace_id = e.workspace_id
         AND o.epoch = e.epoch
         AND o.order_id = e.order_id
        WHERE e.workspace_id = ? AND e.epoch = ? AND e.execution_id = ? AND o.admission_id = ?
      `).get(context.workspaceId, context.epoch, executionId, admissionId),
    )
  }

  hasInpatientExecutionForOrder(context: ScopeContext, orderId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_execution
      WHERE workspace_id = ? AND epoch = ? AND order_id = ?
    `).get(context.workspaceId, context.epoch, orderId) !== undefined
  }

  hasInpatientExecutionAtExactTime(context: ScopeContext, orderId: string, scheduledFor: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_execution
      WHERE workspace_id = ? AND epoch = ? AND order_id = ? AND scheduled_for = ?
    `).get(context.workspaceId, context.epoch, orderId, scheduledFor) !== undefined
  }

  hasInpatientExecutionAtJulianTime(context: ScopeContext, orderId: string, scheduledFor: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_execution
      WHERE workspace_id = ? AND epoch = ? AND order_id = ?
        AND julianday(scheduled_for) = julianday(?)
    `).get(context.workspaceId, context.epoch, orderId, scheduledFor) !== undefined
  }

  insertInpatientExecution(
    context: ScopeContext,
    input: {
      readonly executionId: string
      readonly orderId: string
      readonly scheduledFor: string
      readonly reason: string | null
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_execution (
        workspace_id, epoch, execution_id, order_id, scheduled_for, status, reason
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.executionId,
      input.orderId,
      input.scheduledFor,
      input.reason,
    )
  }

  updateInpatientExecutionStatusOptimistic(
    context: ScopeContext,
    input: {
      readonly executionId: string
      readonly expectedVersion: number
      readonly status: 'dispensed' | 'completed' | 'cancelled'
      readonly administrationId: string | null
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE inpatient_execution
      SET status = ?, version = version + 1, administration_id = ?
      WHERE workspace_id = ? AND epoch = ? AND execution_id = ? AND version = ?
    `).run(
      input.status,
      input.administrationId,
      context.workspaceId,
      context.epoch,
      input.executionId,
      input.expectedVersion,
    )
    return result.changes === 1
  }

  readDailyInpatientMedicationUsage(
    context: ScopeContext,
    admissionId: string,
    catalogItemIds: readonly string[],
    now: string,
  ): { readonly prnTasks: number; readonly dailyQuantity: number } {
    if (catalogItemIds.length === 0) {
      return { prnTasks: 0, dailyQuantity: 0 }
    }
    const placeholders = catalogItemIds.map(() => '?').join(', ')
    const row = z.object({ prn_tasks: z.number(), daily_quantity: z.number() }).parse(
      this.#database.driver.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN o.frequency_code = 'PRN' THEN 1 ELSE 0 END), 0) AS prn_tasks,
          COALESCE(SUM(o.dose_quantity), 0) AS daily_quantity
        FROM inpatient_execution e
        JOIN inpatient_order o
          ON o.workspace_id = e.workspace_id
         AND o.epoch = e.epoch
         AND o.order_id = e.order_id
        WHERE e.workspace_id = ? AND e.epoch = ? AND o.admission_id = ?
          AND o.kind = 'medication'
          AND o.catalog_item_id IN (${placeholders})
          AND date(e.scheduled_for, '+8 hours') = date(?, '+8 hours')
          AND e.status <> 'cancelled'
      `).get(context.workspaceId, context.epoch, admissionId, ...catalogItemIds, now),
    )
    return { prnTasks: row.prn_tasks, dailyQuantity: row.daily_quantity }
  }

  listInpatientDispenses(
    context: ScopeContext,
    admissionId: string,
    medicationOnly = false,
  ): InpatientDispenseRow[] {
    const kindClause = medicationOnly ? "AND o.kind = 'medication'" : ''
    return z.array(inpatientDispenseRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT d.* FROM inpatient_dispense d
        JOIN inpatient_execution e
          ON e.workspace_id = d.workspace_id
         AND e.epoch = d.epoch
         AND e.execution_id = d.execution_id
        JOIN inpatient_order o
          ON o.workspace_id = e.workspace_id
         AND o.epoch = e.epoch
         AND o.order_id = e.order_id
        WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ? ${kindClause}
        ORDER BY julianday(d.dispensed_at), d.dispense_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertInpatientDispense(
    context: ScopeContext,
    input: {
      readonly dispenseId: string
      readonly executionId: string
      readonly lotId: string
      readonly quantity: number
      readonly dispensedAt: string
      readonly dispensedBy: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_dispense (
        workspace_id, epoch, dispense_id, execution_id, lot_id, quantity, dispensed_at, dispensed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.dispenseId,
      input.executionId,
      input.lotId,
      input.quantity,
      input.dispensedAt,
      input.dispensedBy,
    )
  }

  // ── Intraoperative medication records (table owned by pharmacy) ─────────────

  listSurgeryMedicationsForExecution(
    context: ScopeContext,
    executionId: string,
  ): Array<{
    medication_use_id: string
    administration_id: string
    medication_id: string
    catalog_version: number
    display: string
    dose_text: string
    quantity: number
    unit: string
    route_code: z.infer<typeof medicationRouteSchema>
    price_fen: number
    amount_fen: number
    recorded_at: string
    recorded_by: string
    practitioner_role_id: string
    note: string
  }> {
    return z.array(z.object({
      medication_use_id: z.string(),
      administration_id: z.string(),
      medication_id: z.string(),
      catalog_version: z.number().int().positive(),
      display: z.string(),
      dose_text: z.string(),
      quantity: z.number().int().positive(),
      unit: z.string(),
      route_code: medicationRouteSchema,
      price_fen: z.number().int().nonnegative(),
      amount_fen: z.number().int().nonnegative(),
      recorded_at: z.string(),
      recorded_by: z.string(),
      practitioner_role_id: z.string(),
      note: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT medication_use_id, administration_id, medication_id, catalog_version,
          display, dose_text, quantity, unit, route_code, price_fen, amount_fen,
          recorded_at, recorded_by, practitioner_role_id, note
        FROM inpatient_surgery_medication
        WHERE workspace_id = ? AND epoch = ? AND execution_id = ?
        ORDER BY julianday(recorded_at), medication_use_id
      `).all(context.workspaceId, context.epoch, executionId),
    )
  }

  insertSurgeryMedication(
    context: ScopeContext,
    input: {
      readonly medicationUseId: string
      readonly executionId: string
      readonly administrationId: string
      readonly medicationId: string
      readonly catalogVersion: number
      readonly display: string
      readonly doseText: string
      readonly quantity: number
      readonly unit: string
      readonly routeCode: z.infer<typeof medicationRouteSchema>
      readonly priceFen: number
      readonly amountFen: number
      readonly recordedAt: string
      readonly recordedBy: string
      readonly practitionerRoleId: string
      readonly note: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_surgery_medication (
        workspace_id, epoch, medication_use_id, execution_id, administration_id,
        medication_id, catalog_version, display, dose_text, quantity, unit,
        route_code, price_fen, amount_fen, recorded_at, recorded_by, practitioner_role_id, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.medicationUseId,
      input.executionId,
      input.administrationId,
      input.medicationId,
      input.catalogVersion,
      input.display,
      input.doseText,
      input.quantity,
      input.unit,
      input.routeCode,
      input.priceFen,
      input.amountFen,
      input.recordedAt,
      input.recordedBy,
      input.practitionerRoleId,
      input.note,
    )
  }

  hasPendingInpatientOrders(context: ScopeContext, admissionId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_order
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        AND state NOT IN ('stopped', 'completed', 'returned')
      LIMIT 1
    `).get(context.workspaceId, context.epoch, admissionId) !== undefined
  }

  hasPendingInpatientExecutions(context: ScopeContext, admissionId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_execution e
      JOIN inpatient_order o
        ON o.workspace_id = e.workspace_id
       AND o.epoch = e.epoch
       AND o.order_id = e.order_id
      WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ?
        AND e.status NOT IN ('completed', 'cancelled')
      LIMIT 1
    `).get(context.workspaceId, context.epoch, admissionId) !== undefined
  }

  listInventoryLotsByMedication(
    context: ScopeContext,
    medicationId: string,
  ): Array<{ id: string; version: number; quantityOnHand: number; expiresOn: string }> {
    return z.array(z.object({
      id: z.string(),
      version: z.number(),
      quantityOnHand: z.number(),
      expiresOn: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT lot_id AS id, version, quantity_on_hand AS quantityOnHand, expires_on AS expiresOn
        FROM inventory_lot
        WHERE workspace_id = ? AND epoch = ? AND medication_id = ?
        ORDER BY lot_id
      `).all(context.workspaceId, context.epoch, medicationId),
    )
  }

  hasInventoryLotForMedication(context: ScopeContext, medicationId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM inventory_lot WHERE workspace_id = ? AND epoch = ? AND medication_id = ? LIMIT 1',
    ).get(context.workspaceId, context.epoch, medicationId) !== undefined
  }

  insertInventoryLot(
    context: ScopeContext,
    input: {
      readonly lotId: string
      readonly medicationId: string
      readonly locationId: string
      readonly lotNumber: string
      readonly expiresOn: string
      readonly quantityOnHand: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inventory_lot (
        workspace_id, epoch, lot_id, medication_id, location_id, lot_number, expires_on, quantity_on_hand, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      context.workspaceId,
      context.epoch,
      input.lotId,
      input.medicationId,
      input.locationId,
      input.lotNumber,
      input.expiresOn,
      input.quantityOnHand,
    )
  }

  listInpatientMedicationsForHistory(
    context: ScopeContext,
    admissionId: string,
  ): Array<{
    display: string
    doseText: string
    frequencyCode: string
    routeCode: z.infer<typeof medicationRouteSchema>
    state: 'signed' | 'verified' | 'stop-requested' | 'stopped' | 'completed'
  }> {
    return z.array(z.object({
      display: z.string(),
      dose_text: z.string(),
      frequency_code: z.string(),
      route_code: medicationRouteSchema,
      state: z.enum(['signed', 'verified', 'stop-requested', 'stopped', 'completed']),
    })).parse(
      this.#database.driver.prepare(`
        SELECT display, dose_text, frequency_code, route_code, state
        FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          AND kind = 'medication'
          AND state IN ('signed', 'verified', 'stop-requested', 'stopped', 'completed')
        ORDER BY signed_at, order_id
      `).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => ({
      display: row.display,
      doseText: row.dose_text,
      frequencyCode: row.frequency_code,
      routeCode: row.route_code,
      state: row.state,
    }))
  }

  // ── Outpatient completion & legacy revisit prescription helpers ────────────

  hasActiveUndispensedPrescription(context: ScopeContext, caseId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM prescription AS p
      LEFT JOIN prescription_withdrawal AS w
        ON w.workspace_id = p.workspace_id AND w.epoch = p.epoch AND w.prescription_id = p.prescription_id
      WHERE p.workspace_id = ? AND p.epoch = ? AND p.case_id = ?
        AND w.withdrawal_id IS NULL
        AND p.prescription_category != 'external'
        AND p.status NOT IN ('dispensed', 'returned', 'withdrawn')
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId) !== undefined
  }

  hasPrescriptionDraftState(context: ScopeContext, caseId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM prescription_draft_state WHERE workspace_id = ? AND epoch = ? AND case_id = ? LIMIT 1',
    ).get(context.workspaceId, context.epoch, caseId) !== undefined
  }

  findLegacyCasePrescription(context: ScopeContext, caseId: string) {
    return z.object({
      prescription_id: z.string(),
      prescription_number: z.string(),
      status: z.string(),
      version: z.number().int().positive(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT prescription_id, prescription_number, status, version
        FROM prescription
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findLegacyDraftPrescriptionByCase(context: ScopeContext, caseId: string) {
    return z.object({
      prescription_id: z.string(),
      version: z.number().int().positive(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT prescription_id, version FROM prescription
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'draft'
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findLegacyDraftPrescriptionById(context: ScopeContext, prescriptionId: string) {
    return z.object({
      prescription_number: z.string(),
      version: z.number().int().positive(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT prescription_number, version FROM prescription
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ? AND status = 'draft'
      `).get(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  listLegacyPrescriptionItemDetails(context: ScopeContext, prescriptionId: string) {
    return z.array(z.object({
      medication_request_id: z.string(),
      medication_id: z.string(),
      quantity: z.number().int().positive(),
      dose_text: z.string(),
      frequency_code: z.string(),
      route_code: z.string(),
      course_days: z.number().int().positive(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT medication_request_id, medication_id, quantity, dose_text, frequency_code, route_code, course_days
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        ORDER BY medication_request_id
      `).all(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  listCasePrescriptionMedicationRequestIds(context: ScopeContext, caseId: string): string[] {
    return z.array(z.object({ medication_request_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT item.medication_request_id
        FROM prescription_item AS item
        JOIN prescription
          ON prescription.workspace_id = item.workspace_id
         AND prescription.epoch = item.epoch
         AND prescription.prescription_id = item.prescription_id
        WHERE item.workspace_id = ? AND item.epoch = ? AND prescription.case_id = ?
        ORDER BY item.medication_request_id
      `).all(context.workspaceId, context.epoch, caseId),
    ).map(row => row.medication_request_id)
  }

  countEpochPrescriptions(context: ScopeContext): number {
    return z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(
        'SELECT COUNT(*) AS count FROM prescription WHERE workspace_id = ? AND epoch = ?',
      ).get(context.workspaceId, context.epoch),
    ).count
  }

  insertLegacyDraftPrescription(
    context: ScopeContext,
    input: {
      readonly prescriptionId: string
      readonly caseId: string
      readonly prescriptionNumber: string
      readonly authoredBy: string
      readonly authoredAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number,
        status, version, authored_by, authored_at
      ) VALUES (?, ?, ?, ?, ?, 'draft', 1, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.prescriptionId,
      input.caseId,
      input.prescriptionNumber,
      input.authoredBy,
      input.authoredAt,
    )
  }

  incrementLegacyDraftPrescriptionVersion(
    context: ScopeContext,
    prescriptionId: string,
    expectedVersion: number,
  ): boolean {
    const update = this.#database.driver.prepare(`
      UPDATE prescription SET version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        AND status = 'draft' AND version = ?
    `).run(context.workspaceId, context.epoch, prescriptionId, expectedVersion)
    return update.changes === 1
  }

  insertLegacyPrescriptionItem(
    context: ScopeContext,
    input: {
      readonly prescriptionId: string
      readonly medicationRequestId: string
      readonly medicationId: string
      readonly snapshotJson: string
      readonly quantity: number
      readonly doseText: string
      readonly frequencyCode: string
      readonly routeCode: string
      readonly courseDays: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO prescription_item (
        workspace_id, epoch, prescription_id, medication_request_id,
        medication_id, medication_snapshot_json, quantity, dose_text,
        frequency_code, route_code, course_days
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.prescriptionId,
      input.medicationRequestId,
      input.medicationId,
      input.snapshotJson,
      input.quantity,
      input.doseText,
      input.frequencyCode,
      input.routeCode,
      input.courseDays,
    )
  }

  updateLegacyPrescriptionItem(
    context: ScopeContext,
    input: {
      readonly prescriptionId: string
      readonly medicationRequestId: string
      readonly medicationId: string
      readonly snapshotJson: string
      readonly quantity: number
      readonly doseText: string
      readonly frequencyCode: string
      readonly routeCode: string
      readonly courseDays: number
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE prescription_item
      SET medication_id = ?, medication_snapshot_json = ?, quantity = ?,
        dose_text = ?, frequency_code = ?, route_code = ?, course_days = ?
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        AND medication_request_id = ?
    `).run(
      input.medicationId,
      input.snapshotJson,
      input.quantity,
      input.doseText,
      input.frequencyCode,
      input.routeCode,
      input.courseDays,
      context.workspaceId,
      context.epoch,
      input.prescriptionId,
      input.medicationRequestId,
    )
  }

  deleteLegacyPrescriptionItem(
    context: ScopeContext,
    prescriptionId: string,
    medicationRequestId: string,
  ): void {
    this.#database.driver.prepare(`
      DELETE FROM prescription_item
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        AND medication_request_id = ?
    `).run(context.workspaceId, context.epoch, prescriptionId, medicationRequestId)
  }

  markLegacyPrescriptionSigned(context: ScopeContext, prescriptionId: string, signedAt: string): void {
    this.#database.driver.prepare(`
      UPDATE prescription
      SET status = 'signed', version = version + 1, signed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ? AND status = 'draft'
    `).run(signedAt, context.workspaceId, context.epoch, prescriptionId)
  }

  freezeLegacyPrescriptionItemCoverage(
    context: ScopeContext,
    prescriptionId: string,
    medicationRequestId: string,
    unitPriceFen: number,
    coverageJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE prescription_item
      SET unit_price_fen = ?, coverage_json = ?
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ? AND medication_request_id = ?
    `).run(unitPriceFen, coverageJson, context.workspaceId, context.epoch, prescriptionId, medicationRequestId)
  }

  seedEpochInventoryLots(
    workspaceId: string,
    epoch: string,
    lots: ReadonlyArray<{
      readonly lotId: string
      readonly itemId: string
      readonly lotNumber: string
      readonly expiresOn: string
      readonly quantity: number
    }>,
  ): void {
    const insertLot = this.#database.driver.prepare(`
      INSERT INTO inventory_lot (
        workspace_id, epoch, lot_id, medication_id, location_id,
        lot_number, expires_on, quantity_on_hand, version
      ) VALUES (?, ?, ?, ?, 'location-pharmacist', ?, ?, ?, 1)
    `)
    for (const lot of lots) {
      insertLot.run(
        workspaceId,
        epoch,
        lot.lotId,
        lot.itemId,
        lot.lotNumber,
        lot.expiresOn,
        lot.quantity,
      )
    }
  }

  // ── Peer-port own-table read helpers (billing / cds / agent-runtime) ───────

  listPrescriptionItemsForBilling(
    context: ScopeContext,
    prescriptionId: string,
  ): Array<{
    readonly medicationRequestId: string
    readonly medicationId: string
    readonly medicationSnapshotJson: string
    readonly quantity: number
    readonly unitPriceFen: number | null
    readonly coverageJson: string | null
  }> {
    return z.array(z.object({
      medication_request_id: z.string(),
      medication_id: z.string(),
      medication_snapshot_json: z.string(),
      quantity: z.number().int().positive(),
      unit_price_fen: z.number().int().nonnegative().nullable(),
      coverage_json: z.string().nullable(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT medication_request_id, medication_id, medication_snapshot_json, quantity, unit_price_fen, coverage_json
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        ORDER BY rowid
      `).all(context.workspaceId, context.epoch, prescriptionId),
    ).map((row) => ({
      medicationRequestId: row.medication_request_id,
      medicationId: row.medication_id,
      medicationSnapshotJson: row.medication_snapshot_json,
      quantity: row.quantity,
      unitPriceFen: row.unit_price_fen,
      coverageJson: row.coverage_json,
    }))
  }

  listInactivePrescriptionIds(context: ScopeContext): Set<string> {
    return new Set(
      z.array(z.object({ prescription_id: z.string() }).strict()).parse(
        this.#database.driver.prepare(
          `SELECT p.prescription_id FROM prescription p WHERE p.workspace_id = ? AND p.epoch = ?
            AND (p.status IN ('withdrawn', 'returned') OR EXISTS (SELECT 1 FROM prescription_withdrawal w
              WHERE w.workspace_id = p.workspace_id AND w.epoch = p.epoch AND w.prescription_id = p.prescription_id))`,
        ).all(context.workspaceId, context.epoch),
      ).map((row) => row.prescription_id),
    )
  }

  readPrescriptionPaymentState(
    context: ScopeContext,
    prescriptionId: string,
  ): { readonly status: string; readonly withdrawn: boolean } | undefined {
    const row = z.object({
      status: z.string(),
      withdrawal_id: z.string().nullable(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT p.status, w.withdrawal_id
        FROM prescription AS p
        LEFT JOIN prescription_withdrawal AS w
          ON w.workspace_id = p.workspace_id AND w.epoch = p.epoch AND w.prescription_id = p.prescription_id
        WHERE p.workspace_id = ? AND p.epoch = ? AND p.prescription_id = ?
      `).get(context.workspaceId, context.epoch, prescriptionId),
    )
    return row === undefined
      ? undefined
      : {
          status: row.status,
          withdrawn: row.withdrawal_id !== null || row.status === 'withdrawn' || row.status === 'returned',
        }
  }

  listPrescriptionChargeItemRows(
    context: ScopeContext,
    prescriptionId: string,
  ): Array<{ readonly medication_request_id: string; readonly medication_id: string; readonly quantity: number }> {
    return z.array(z.object({
      medication_request_id: z.string(),
      medication_id: z.string(),
      quantity: z.number().int().positive(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT medication_request_id, medication_id, quantity
        FROM prescription_item
        WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
        ORDER BY medication_request_id
      `).all(context.workspaceId, context.epoch, prescriptionId),
    )
  }

  readOutpatientPrescriptionDraftItems(
    context: ScopeContext,
    caseId: string,
  ): Array<{ readonly catalogItemId: string; readonly doseText?: string | undefined; readonly frequencyCode?: string | undefined }> {
    const draft = z.object({ draft_json: z.string().nullable() }).strict().optional().parse(
      this.#database.driver.prepare(
        'SELECT draft_json FROM prescription_draft_state WHERE workspace_id = ? AND epoch = ? AND case_id = ?',
      ).get(context.workspaceId, context.epoch, caseId),
    )
    if (!draft?.draft_json) return []
    return z.object({
      items: z.array(z.object({
        catalogItemId: z.string(),
        doseText: z.string().optional(),
        frequencyCode: z.string().optional(),
      }).loose()),
    }).loose().parse(JSON.parse(draft.draft_json)).items
  }

  readActiveOutpatientPrescriptionItems(
    context: ScopeContext,
    caseId: string,
  ): Array<{
    readonly catalogItemId: string
    readonly external: boolean
    readonly doseText: string
    readonly frequencyCode: string
  }> {
    return this.listActiveCasePrescriptionItems(context, caseId).map(item => ({
      catalogItemId: item.medication_id,
      external: item.prescription_category === 'external',
      doseText: item.dose_text,
      frequencyCode: item.frequency_code,
    }))
  }

  readReturnedPrescriptionResolutionSnapshot(context: ScopeContext, caseId: string): {
    readonly returned: Array<{
      readonly prescriptionId: string
      readonly batchId: string
      readonly returnedAt: string
      readonly returnWatermarkId: string
    }>
    readonly candidateReplacements: Array<{
      readonly prescriptionId: string
      readonly batchId: string
      readonly authoredAt: string
    }>
    readonly latestActiveNoMedication?: {
      readonly authoredAt: string
      readonly conclusionId: string
    } | undefined
  } {
    const returnedRows = z.array(z.object({
      prescription_id: z.string(),
      batch_id: z.string(),
      review_id: z.string().nullable(),
      returned_at: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT p.prescription_id,
          COALESCE(p.batch_id, p.prescription_id) AS batch_id,
          r.review_id,
          COALESCE(r.reviewed_at, p.authored_at) AS returned_at
        FROM prescription AS p
        LEFT JOIN prescription_review AS r
          ON r.workspace_id = p.workspace_id AND r.epoch = p.epoch
         AND r.prescription_id = p.prescription_id AND r.status = 'returned'
        WHERE p.workspace_id = ? AND p.epoch = ? AND p.case_id = ? AND p.status = 'returned'
        ORDER BY COALESCE(r.reviewed_at, p.authored_at) ASC, COALESCE(r.review_id, p.prescription_id) ASC
      `).all(context.workspaceId, context.epoch, caseId),
    )
    if (returnedRows.length === 0) {
      return { returned: [], candidateReplacements: [] }
    }
    const replacementRows = z.array(z.object({
      prescription_id: z.string(),
      batch_id: z.string(),
      authored_at: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT p.prescription_id,
          COALESCE(p.batch_id, p.prescription_id) AS batch_id,
          p.authored_at
        FROM prescription AS p
        LEFT JOIN prescription_withdrawal AS w
          ON w.workspace_id = p.workspace_id AND w.epoch = p.epoch AND w.prescription_id = p.prescription_id
        WHERE p.workspace_id = ? AND p.epoch = ? AND p.case_id = ?
          AND p.status NOT IN ('draft', 'withdrawn', 'returned')
          AND w.withdrawal_id IS NULL
        ORDER BY p.authored_at ASC, p.prescription_id ASC
      `).all(context.workspaceId, context.epoch, caseId),
    )
    const latestNoMed = z.object({
      conclusion_id: z.string(),
      authored_at: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT c.conclusion_id, c.authored_at
        FROM no_medication_conclusion AS c
        LEFT JOIN no_medication_conclusion_withdrawal AS w
          ON w.workspace_id = c.workspace_id AND w.epoch = c.epoch AND w.conclusion_id = c.conclusion_id
        WHERE c.workspace_id = ? AND c.epoch = ? AND c.case_id = ?
          AND w.withdrawal_id IS NULL
        ORDER BY c.authored_at DESC, c.conclusion_id DESC
        LIMIT 1
      `).get(context.workspaceId, context.epoch, caseId),
    )
    return {
      returned: returnedRows.map(row => ({
        prescriptionId: row.prescription_id,
        batchId: row.batch_id,
        returnedAt: row.returned_at,
        returnWatermarkId: row.review_id ?? row.prescription_id,
      })),
      candidateReplacements: replacementRows.map(row => ({
        prescriptionId: row.prescription_id,
        batchId: row.batch_id,
        authoredAt: row.authored_at,
      })),
      ...(latestNoMed === undefined
        ? {}
        : {
            latestActiveNoMedication: {
              authoredAt: latestNoMed.authored_at,
              conclusionId: latestNoMed.conclusion_id,
            },
          }),
    }
  }

  findLatestUnresolvedReturnedPrescriptionId(context: ScopeContext, caseId: string): string | undefined {
    const snapshot = this.readReturnedPrescriptionResolutionSnapshot(context, caseId)
    if (snapshot.returned.length === 0) return undefined
    const usedReplacements = new Set<string>()
    let latestUnresolved: string | undefined
    for (const item of snapshot.returned) {
      if (
        snapshot.latestActiveNoMedication !== undefined
        && (
          snapshot.latestActiveNoMedication.authoredAt > item.returnedAt
          || (
            snapshot.latestActiveNoMedication.authoredAt === item.returnedAt
            && snapshot.latestActiveNoMedication.conclusionId > item.returnWatermarkId
          )
        )
      ) {
        continue
      }
      const matched = snapshot.candidateReplacements.find(candidate => (
        !usedReplacements.has(candidate.prescriptionId)
        && candidate.batchId !== item.batchId
        && (
          candidate.authoredAt > item.returnedAt
          || (candidate.authoredAt === item.returnedAt && candidate.prescriptionId > item.returnWatermarkId)
        )
      ))
      if (matched !== undefined) {
        usedReplacements.add(matched.prescriptionId)
      } else {
        latestUnresolved = item.prescriptionId
      }
    }
    return latestUnresolved
  }

  hasUnresolvedReturnedPrescription(context: ScopeContext, caseId: string): boolean {
    return this.findLatestUnresolvedReturnedPrescriptionId(context, caseId) !== undefined
  }

  readLocalPrescriptionMetaByMedicationRequestId(
    context: ScopeContext,
  ): Map<string, { readonly courseDurationMs: number; readonly prescriptionStatus: string }> {
    const rows = z.array(z.object({
      course_days: z.number().int().positive(),
      medication_request_id: z.string(),
      status: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT pi.medication_request_id, pi.course_days, p.status
        FROM prescription_item pi
        JOIN prescription p
          ON p.workspace_id = pi.workspace_id
         AND p.epoch = pi.epoch
         AND p.prescription_id = pi.prescription_id
        WHERE pi.workspace_id = ? AND pi.epoch = ?
      `).all(context.workspaceId, context.epoch),
    )
    const map = new Map<string, { readonly courseDurationMs: number; readonly prescriptionStatus: string }>()
    for (const row of rows) {
      map.set(row.medication_request_id, {
        courseDurationMs: row.course_days * 86_400_000,
        prescriptionStatus: row.status,
      })
    }
    return map
  }

  listWithdrawnPrescriptionMedicationRequestIds(context: ScopeContext): Set<string> {
    return new Set(
      z.array(z.object({ medication_request_id: z.string() }).strict()).parse(
        this.#database.driver.prepare(`
          SELECT pi.medication_request_id
          FROM prescription_item pi
          JOIN prescription_withdrawal pw
            ON pw.workspace_id = pi.workspace_id
           AND pw.epoch = pi.epoch
           AND pw.prescription_id = pi.prescription_id
          WHERE pi.workspace_id = ? AND pi.epoch = ?
        `).all(context.workspaceId, context.epoch),
      ).map(row => row.medication_request_id),
    )
  }

  listCompletedInpatientMedicationExecutions(
    context: ScopeContext,
    admissionId: string,
  ): Array<{ readonly administrationId: string | null; readonly scheduledFor: string }> {
    return z.array(z.object({
      administration_id: z.string().nullable(),
      scheduled_for: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT e.scheduled_for, e.administration_id
        FROM inpatient_execution e
        JOIN inpatient_order o
          ON o.workspace_id = e.workspace_id
         AND o.epoch = e.epoch
         AND o.order_id = e.order_id
        WHERE e.workspace_id = ? AND e.epoch = ? AND o.admission_id = ?
          AND o.kind = 'medication' AND e.status = 'completed'
      `).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => ({
      administrationId: row.administration_id,
      scheduledFor: row.scheduled_for,
    }))
  }

  listActiveExecutedInpatientMedicationOrders(
    context: ScopeContext,
    admissionId: string,
  ): Array<{ readonly catalogItemId: string; readonly display: string; readonly orderId: string; readonly version: number }> {
    return z.array(z.object({
      catalog_item_id: z.string(),
      display: z.string(),
      order_id: z.string(),
      version: z.number(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT o.order_id, o.catalog_item_id, o.display, o.version
        FROM inpatient_order o
        WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ?
          AND o.kind = 'medication' AND o.state IN ('signed', 'verified', 'stop-requested')
          AND EXISTS (
            SELECT 1 FROM inpatient_execution e
            WHERE e.workspace_id = o.workspace_id
              AND e.epoch = o.epoch
              AND e.order_id = o.order_id
              AND e.status = 'completed'
          )
      `).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => ({
      catalogItemId: row.catalog_item_id,
      display: row.display,
      orderId: row.order_id,
      version: row.version,
    }))
  }

  listInpatientMedicationOrdersWithExecutionsByAdmissionIds(
    context: ScopeContext,
    admissionIds: readonly string[],
  ): Array<{
    readonly admissionId: string
    readonly catalogItemId: string
    readonly completedExecutions: Array<{ readonly administrationId: string | null; readonly scheduledFor: string }>
    readonly display: string
    readonly orderId: string
    readonly signedAt: string
    readonly state: string
    readonly stoppedAt: string | null
    readonly version: number
  }> {
    if (admissionIds.length === 0) return []
    const placeholders = admissionIds.map(() => '?').join(', ')
    const orders = z.array(z.object({
      admission_id: z.string(),
      catalog_item_id: z.string(),
      display: z.string(),
      order_id: z.string(),
      signed_at: z.string(),
      state: z.string(),
      stopped_at: z.string().nullable(),
      version: z.number(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT admission_id, order_id, catalog_item_id, display, state, version, signed_at, stopped_at
        FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND admission_id IN (${placeholders})
          AND kind = 'medication'
      `).all(context.workspaceId, context.epoch, ...admissionIds),
    )
    const completedExecStmt = this.#database.driver.prepare(`
      SELECT scheduled_for, administration_id
      FROM inpatient_execution
      WHERE workspace_id = ? AND epoch = ? AND order_id = ? AND status = 'completed'
    `)
    return orders.map(order => {
      const execs = z.array(z.object({
        administration_id: z.string().nullable(),
        scheduled_for: z.string(),
      }).strict()).parse(completedExecStmt.all(context.workspaceId, context.epoch, order.order_id))
      return {
        admissionId: order.admission_id,
        catalogItemId: order.catalog_item_id,
        completedExecutions: execs.map(exec => ({
          administrationId: exec.administration_id,
          scheduledFor: exec.scheduled_for,
        })),
        display: order.display,
        orderId: order.order_id,
        signedAt: order.signed_at,
        state: order.state,
        stoppedAt: order.stopped_at,
        version: order.version,
      }
    })
  }

  listLongTermInpatientMedicationsBeforeCutoff(
    context: ScopeContext,
    admissionId: string,
    cutoff: string,
    includeStoppedAfterCutoff: boolean,
  ): Array<{ readonly catalogItemId: string; readonly orderId: string; readonly stoppedAt: string | null }> {
    const rows = z.array(z.object({
      catalog_item_id: z.string(),
      order_id: z.string(),
      stopped_at: z.string().nullable(),
    }).strict()).parse(
      includeStoppedAfterCutoff
        ? this.#database.driver.prepare(`
            SELECT order_id, catalog_item_id, stopped_at FROM inpatient_order
            WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND kind = 'medication' AND duration = 'long'
              AND julianday(signed_at) <= julianday(?) AND (stopped_at IS NULL OR julianday(stopped_at) >= julianday(?))
          `).all(context.workspaceId, context.epoch, admissionId, cutoff, cutoff)
        : this.#database.driver.prepare(`
            SELECT order_id, catalog_item_id, stopped_at FROM inpatient_order
            WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND kind = 'medication' AND duration = 'long'
              AND julianday(signed_at) <= julianday(?) AND stopped_at IS NULL
          `).all(context.workspaceId, context.epoch, admissionId, cutoff),
    )
      return rows.map(row => ({
      catalogItemId: row.catalog_item_id,
      orderId: row.order_id,
      stoppedAt: row.stopped_at,
    }))
  }

  listPendingInpatientOrdersWithExecCount(
    context: ScopeContext,
    admissionId: string,
  ): Array<{
    readonly orderId: string
    readonly kind: string
    readonly display: string
    readonly duration: string
    readonly frequencyCode: z.infer<typeof medicationFrequencySchema>
    readonly doseQuantity: number
    readonly priceFen: number
    readonly pendingExecutions: number
  }> {
    return z.array(z.object({
      order_id: z.string(),
      kind: z.string(),
      display: z.string(),
      duration: z.string(),
      frequency_code: medicationFrequencySchema,
      dose_quantity: z.number(),
      price_fen: z.number(),
      pending_executions: z.number(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT o.order_id, o.kind, o.display, o.duration, o.frequency_code, o.dose_quantity, o.price_fen,
          (SELECT COUNT(*) FROM inpatient_execution e WHERE e.workspace_id = o.workspace_id AND e.epoch = o.epoch
            AND e.order_id = o.order_id AND e.status = 'pending') AS pending_executions
        FROM inpatient_order o
        WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ? AND o.state NOT IN ('stopped', 'completed', 'returned')
        ORDER BY o.order_id
      `).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => ({
      orderId: row.order_id,
      kind: row.kind,
      display: row.display,
      duration: row.duration,
      frequencyCode: row.frequency_code,
      doseQuantity: row.dose_quantity,
      priceFen: row.price_fen,
      pendingExecutions: row.pending_executions,
    }))
  }

  listInpatientOrderDependencyFacts(
    context: ScopeContext,
    admissionId: string,
  ): {
    readonly orders: Array<{ readonly order_id: string; readonly version: number; readonly state: string }>
    readonly executions: Array<{ readonly execution_id: string; readonly version: number; readonly status: string }>
  } {
    const executions = z.array(z.object({
      execution_id: z.string(),
      version: z.number(),
      status: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT e.execution_id, e.version, e.status
        FROM inpatient_execution e
        JOIN inpatient_order o
          ON o.workspace_id = e.workspace_id AND o.epoch = e.epoch AND o.order_id = e.order_id
        WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ?
        ORDER BY e.execution_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
    const orders = z.array(z.object({
      order_id: z.string(),
      version: z.number(),
      state: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT order_id, version, state
        FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY order_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
    return { orders, executions }
  }
}
