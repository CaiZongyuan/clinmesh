import { paymentAllocationSchema, paymentRecordedTendersSchema, paymentTendersSchema } from '@clinmesh/contracts/his'
import type { InsuranceTarget } from '@clinmesh/contracts/insurance'
import { refundAttemptSchema, refundPreviewInputSchema, type refundSourceKindSchema } from '@clinmesh/contracts/refunds'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

const outcomeSchema = z.enum(['success', 'declined', 'ambiguous'])

// Registration has always accepted safe-integer cash deposits above the explicit
// tender limit. This internal read schema preserves that policy without widening inputs.
const recordedTendersSchema = paymentRecordedTendersSchema.or(z.tuple([
  z.object({ method: z.literal('cash'), amountFen: z.number().int().nonnegative().safe() }).strict(),
]))

const collectionAttemptRowSchema = z.object({
  paymentId: z.string(),
  ownerKind: z.enum(['outpatient', 'inpatient']),
  ownerId: z.string(),
  patientId: z.string(),
  encounterId: z.string(),
  purpose: z.enum(['outpatient-charge', 'inpatient-deposit', 'inpatient-supplement']),
  previewId: z.string(),
  amountFen: z.number().int().nonnegative().safe(),
  initialOutcome: outcomeSchema,
  outcome: outcomeSchema,
  recoveryOutcome: outcomeSchema,
  correlationId: z.string(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  version: z.number().int().positive(),
})

const outpatientAttemptRowSchema = z.object({
  amount_fen: z.number().int().nonnegative(),
  correlation_id: z.string(),
  created_at: z.string(),
  initial_outcome: outcomeSchema,
  outcome: outcomeSchema,
  payment_id: z.string(),
  preview_id: z.string(),
  resolved_at: z.string().nullable(),
})

const refundRowSchema = refundAttemptSchema.extend({
  recoveryOutcome: outcomeSchema,
})

const insuranceEventRowSchema = z.object({
  plan_code: z.enum(['employee-v1', 'resident-v1']),
  target_kind: z.enum(['outpatient', 'inpatient']),
  eligible_delta: z.number().int(),
  fund_delta: z.number().int(),
  account_delta: z.number().int(),
})

const insurancePreviewRowSchema = z.object({
  actor_hash: z.string(),
  token_hash: z.string(),
  expires_at: z.string(),
  data_json: z.string(),
})

const chargeRecordRowSchema = z.object({
  charge_item_id: z.string(),
  case_id: z.string(),
  total_fen: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  category: z.string().min(1),
  status: z.string(),
  source_reference: z.string(),
  description_zh: z.string(),
  coverage_json: z.string().nullable(),
  amount_fen: z.number().int().nonnegative(),
})

const investigationBillingRowSchema = z.object({
  request_id: z.string(),
  case_id: z.string(),
  payment_policy: z.enum(['legacy-unbilled', 'prepaid-v1', 'external-v1', 'waived-v1']),
  charge_item_id: z.string().min(1).nullable(),
  price_json: z.string().min(1).nullable(),
  released_at: z.iso.datetime({ offset: true }).nullable(),
  release_json: z.string().nullable(),
  total_fen: z.number().int().nonnegative().nullable(),
  charge_version: z.number().int().positive().nullable(),
})

const outpatientRefundPreviewRowSchema = z.object({
  payment_id: z.string(),
  charge_item_id: z.string(),
  amount_fen: z.number(),
  source_version: z.number(),
  charge_version: z.number(),
  simulator_rule: refundPreviewInputSchema.shape.simulatorRule,
  actor_context_hash: z.string(),
  token_hash: z.string(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
})

export type CollectionAttemptRow = z.infer<typeof collectionAttemptRowSchema>
export type OutpatientAttemptRow = z.infer<typeof outpatientAttemptRowSchema>
export type RefundAttemptRow = z.infer<typeof refundRowSchema>
export type ChargeRecordRow = z.infer<typeof chargeRecordRowSchema>
export type InvestigationBillingStoredRow = z.infer<typeof investigationBillingRowSchema>
export type OutpatientRefundPreviewRow = z.infer<typeof outpatientRefundPreviewRowSchema>

const OUTPATIENT_ATTEMPT_SELECT = `
  SELECT payment.amount_fen, payment.correlation_id, payment.created_at, payment.payment_id, payment.preview_id,
    payment.outcome AS initial_outcome,
    COALESCE(resolution.outcome, payment.outcome) AS outcome,
    resolution.resolved_at
  FROM collection_transaction AS payment
  LEFT JOIN collection_resolution AS resolution USING (workspace_id, epoch, payment_id)
  WHERE payment.workspace_id = ? AND payment.epoch = ? AND payment.owner_kind = 'outpatient'
`

const REFUND_SELECT = `
  SELECT refund.refund_id AS refundId, refund.source_kind AS sourceKind, refund.source_id AS sourceId,
    refund.basis_id AS basisId, refund.owner_kind AS ownerKind, refund.owner_id AS ownerId, refund.amount_fen AS amountFen,
    refund.outcome AS initialOutcome, COALESCE(resolution.outcome, refund.outcome) AS outcome,
    refund.recovery_outcome AS recoveryOutcome, refund.correlation_id AS correlationId, refund.created_at AS createdAt,
    resolution.resolved_at AS resolvedAt, CASE WHEN resolution.refund_id IS NULL THEN 1 ELSE 2 END AS version
  FROM refund_transaction refund
  LEFT JOIN refund_resolution resolution USING(workspace_id, epoch, refund_id)
  WHERE refund.workspace_id = ? AND refund.epoch = ?
`

/**
 * Shared & outpatient billing repository.
 * Queries ONLY tables owned by `billing` (never `inpatient_drg_*` or foreign domains).
 */
export class BillingRepository {
  constructor(readonly database: ClinMeshDatabase) {}

  get inTransaction(): boolean {
    return this.database.driver.inTransaction
  }

  // ── Collection transactions & tenders ───────────────────────────────────────

  insertCollectionTransaction(
    context: RepositoryContext,
    input: {
      paymentId: string
      ownerKind: 'outpatient' | 'inpatient'
      ownerId: string
      patientId: string
      encounterId: string
      purpose: CollectionAttemptRow['purpose']
      previewId: string
      amountFen: number
      outcome: 'success' | 'declined' | 'ambiguous'
      recoveryOutcome: 'success' | 'declined' | 'ambiguous'
      correlationId: string
      createdAt: string
      tenders: ReadonlyArray<{ method: 'cash' | 'bank-card' | 'mobile'; amountFen: number }>
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO collection_transaction
      (workspace_id, epoch, payment_id, owner_kind, owner_id, patient_id, encounter_id, purpose, preview_id,
        amount_fen, outcome, recovery_outcome, correlation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.paymentId,
        input.ownerKind,
        input.ownerId,
        input.patientId,
        input.encounterId,
        input.purpose,
        input.previewId,
        input.amountFen,
        input.outcome,
        input.recoveryOutcome,
        input.correlationId,
        input.createdAt,
      )
    const insertTender = this.database.driver.prepare('INSERT INTO collection_tender VALUES (?, ?, ?, ?, ?, ?)')
    input.tenders.forEach((tender, position) => {
      insertTender.run(context.workspaceId, context.epoch, input.paymentId, tender.method, tender.amountFen, position)
    })
  }

  findCollectionAttempt(context: RepositoryContext, paymentId: string): CollectionAttemptRow | undefined {
    return collectionAttemptRowSchema.optional().parse(
      this.database.driver.prepare(`SELECT
        payment.payment_id AS paymentId, payment.owner_kind AS ownerKind, payment.owner_id AS ownerId,
        payment.patient_id AS patientId, payment.encounter_id AS encounterId, payment.purpose, payment.preview_id AS previewId,
        payment.amount_fen AS amountFen, payment.outcome AS initialOutcome, COALESCE(resolution.outcome, payment.outcome) AS outcome,
        payment.recovery_outcome AS recoveryOutcome, payment.correlation_id AS correlationId, payment.created_at AS createdAt,
        resolution.resolved_at AS resolvedAt, CASE WHEN resolution.payment_id IS NULL THEN 1 ELSE 2 END AS version
        FROM collection_transaction AS payment LEFT JOIN collection_resolution AS resolution USING(workspace_id, epoch, payment_id)
        WHERE payment.workspace_id = ? AND payment.epoch = ? AND payment.payment_id = ?`)
        .get(context.workspaceId, context.epoch, paymentId),
    )
  }

  listCollectionTenders(context: RepositoryContext, paymentId: string) {
    return recordedTendersSchema.parse(
      this.database.driver.prepare(`SELECT method, amount_fen AS amountFen
        FROM collection_tender WHERE workspace_id = ? AND epoch = ? AND payment_id = ? ORDER BY position`)
        .all(context.workspaceId, context.epoch, paymentId),
    )
  }

  listCollectionTendersForPayments(context: RepositoryContext, paymentIds: readonly string[]) {
    const tenders = new Map<string, Array<{ method: 'cash' | 'bank-card' | 'mobile'; amountFen: number }>>()
    if (paymentIds.length === 0) return tenders
    const rows = z.array(z.object({
      paymentId: z.string(),
      method: z.enum(['cash', 'bank-card', 'mobile']),
      amountFen: z.number().int().nonnegative(),
    })).parse(
      this.database.driver.prepare(`
        SELECT payment_id AS paymentId, method, amount_fen AS amountFen FROM collection_tender
        WHERE workspace_id = ? AND epoch = ? AND payment_id IN (${paymentIds.map(() => '?').join(', ')}) ORDER BY position
      `).all(context.workspaceId, context.epoch, ...paymentIds),
    )
    for (const { paymentId, ...tender } of rows) {
      const recorded = tenders.get(paymentId) ?? []
      recorded.push(tender)
      tenders.set(paymentId, recorded)
    }
    return tenders
  }

  insertCollectionResolution(
    context: RepositoryContext,
    paymentId: string,
    outcome: 'success' | 'declined' | 'ambiguous',
    resolvedAt: string,
  ): void {
    this.database.driver.prepare(`INSERT INTO collection_resolution(workspace_id, epoch, payment_id, outcome, resolved_at)
      VALUES (?, ?, ?, ?, ?)`).run(context.workspaceId, context.epoch, paymentId, outcome, resolvedAt)
  }

  // ── Outpatient payment ledger ───────────────────────────────────────────────

  readOutpatientChargeBalance(context: RepositoryContext, chargeItemId: string): { paidFen: number; unresolved: number } {
    const { paidFen, unresolved } = this.readOutpatientChargeBalances(context, [chargeItemId])[0]!
    return { paidFen, unresolved }
  }

  readOutpatientChargeBalances(context: RepositoryContext, chargeItemIds: readonly string[]) {
    return z.array(z.object({
      chargeItemId: z.string(),
      paidFen: z.number().int().nonnegative(),
      unresolved: z.number().int().nonnegative(),
    })).parse(this.database.driver.prepare(`
      WITH charges AS (SELECT ? AS workspace_id, ? AS epoch, value AS charge_item_id FROM json_each(?))
      SELECT charges.charge_item_id AS chargeItemId,
        SUM(CASE WHEN COALESCE(resolution.outcome, payment.outcome) = 'success'
          THEN allocation.amount_fen ELSE 0 END) - (
          SELECT COALESCE(SUM(refund.amount_fen), 0) FROM refund_transaction refund
          LEFT JOIN refund_resolution result USING(workspace_id, epoch, refund_id)
          WHERE refund.workspace_id = charges.workspace_id AND refund.epoch = charges.epoch
            AND refund.basis_id = 'outpatient-charge:' || charges.charge_item_id
            AND COALESCE(result.outcome, refund.outcome) = 'success'
        ) AS paidFen,
        SUM(CASE WHEN COALESCE(resolution.outcome, payment.outcome) = 'ambiguous'
          THEN 1 ELSE 0 END) + (
          SELECT COUNT(*) FROM refund_transaction refund
          LEFT JOIN refund_resolution result USING(workspace_id, epoch, refund_id)
          WHERE refund.workspace_id = charges.workspace_id AND refund.epoch = charges.epoch
            AND refund.basis_id = 'outpatient-charge:' || charges.charge_item_id
            AND COALESCE(result.outcome, refund.outcome) = 'ambiguous'
        ) AS unresolved
      FROM charges
      LEFT JOIN outpatient_payment_allocation AS allocation USING (workspace_id, epoch, charge_item_id)
      LEFT JOIN collection_transaction AS payment USING (workspace_id, epoch, payment_id)
      LEFT JOIN collection_resolution AS resolution USING (workspace_id, epoch, payment_id)
      GROUP BY charges.charge_item_id
    `).all(context.workspaceId, context.epoch, JSON.stringify(chargeItemIds)))
  }

  listInvestigationAmounts(context: RepositoryContext, requestIds: readonly string[]) {
    return z.array(z.object({
      caseId: z.string(),
      requestId: z.string(),
      chargeItemId: z.string(),
      amountFen: z.number().int().nonnegative(),
    })).parse(this.database.driver.prepare(`
      SELECT b.case_id AS caseId, b.request_id AS requestId, b.charge_item_id AS chargeItemId,
        c.total_fen - COALESCE(SUM(a.amount_fen), 0) AS amountFen
      FROM outpatient_investigation_billing b
      JOIN charge_record c USING (workspace_id, epoch, charge_item_id)
      LEFT JOIN financial_charge_adjustment a USING (workspace_id, epoch, charge_item_id)
      WHERE b.workspace_id = ? AND b.epoch = ? AND b.payment_policy = 'prepaid-v1'
        AND b.request_id IN (SELECT value FROM json_each(?))
      GROUP BY b.request_id
    `).all(context.workspaceId, context.epoch, JSON.stringify(requestIds)))
  }

  insertOutpatientPaymentAllocation(
    context: RepositoryContext,
    paymentId: string,
    caseId: string,
    chargeItemId: string,
    amountFen: number,
    position = 0,
  ): void {
    this.database.driver.prepare(`INSERT INTO outpatient_payment_allocation
      (workspace_id, epoch, payment_id, case_id, charge_item_id, amount_fen, position) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(context.workspaceId, context.epoch, paymentId, caseId, chargeItemId, amountFen, position)
  }

  listOutpatientAllocations(context: RepositoryContext, paymentIds: readonly string[]) {
    const grouped = new Map<string, Array<z.infer<typeof paymentAllocationSchema>>>()
    if (paymentIds.length === 0) return grouped
    const rows = z.array(paymentAllocationSchema.extend({ paymentId: z.string() })).parse(
      this.database.driver.prepare(`
        SELECT payment_id AS paymentId, charge_item_id AS chargeItemId, amount_fen AS amountFen
        FROM outpatient_payment_allocation WHERE workspace_id = ? AND epoch = ? AND payment_id IN (${paymentIds.map(() => '?').join(',')})
        ORDER BY position
      `).all(context.workspaceId, context.epoch, ...paymentIds),
    )
    for (const { paymentId, ...allocation } of rows) {
      const items = grouped.get(paymentId) ?? []
      items.push(allocation)
      grouped.set(paymentId, items)
    }
    return grouped
  }

  findOutpatientAttempt(context: RepositoryContext, paymentId: string): OutpatientAttemptRow | undefined {
    return outpatientAttemptRowSchema.optional().parse(
      this.database.driver.prepare(`${OUTPATIENT_ATTEMPT_SELECT} AND payment.payment_id = ?`)
        .get(context.workspaceId, context.epoch, paymentId),
    )
  }

  countOutpatientAttempts(context: RepositoryContext, caseId: string): number {
    return z.object({ total: z.number().int().nonnegative() }).parse(
      this.database.driver.prepare(`
        SELECT COUNT(*) AS total FROM collection_transaction
        WHERE workspace_id = ? AND epoch = ? AND owner_id = ? AND owner_kind = 'outpatient'
      `).get(context.workspaceId, context.epoch, caseId),
    ).total
  }

  listOutpatientAttemptsPage(
    context: RepositoryContext,
    caseId: string,
    page: number,
    pageSize: number,
  ): OutpatientAttemptRow[] {
    return z.array(outpatientAttemptRowSchema).parse(
      this.database.driver.prepare(`
        ${OUTPATIENT_ATTEMPT_SELECT} AND payment.owner_id = ?
        ORDER BY payment.created_at DESC, payment.payment_id DESC LIMIT ? OFFSET ?
      `).all(context.workspaceId, context.epoch, caseId, pageSize, (page - 1) * pageSize),
    )
  }

  listSuccessfulOutpatientPaymentIds(context: RepositoryContext, caseId: string): string[] {
    return z.array(z.object({ paymentId: z.string() })).parse(
      this.database.driver.prepare(`SELECT p.payment_id AS paymentId
        FROM collection_transaction p LEFT JOIN collection_resolution r USING(workspace_id, epoch, payment_id)
        WHERE p.workspace_id = ? AND p.epoch = ? AND p.owner_id = ? AND p.owner_kind = 'outpatient'
          AND p.amount_fen > 0 AND COALESCE(r.outcome, p.outcome) = 'success'
        ORDER BY p.created_at, p.payment_id`)
        .all(context.workspaceId, context.epoch, caseId),
    ).map(row => row.paymentId)
  }

  // ── Refund transactions & tenders ───────────────────────────────────────────

  readRefundSourceBalance(
    context: RepositoryContext,
    sourceKind: z.infer<typeof refundSourceKindSchema>,
    sourceId: string,
  ): { refundedFen: number; reservedFen: number; version: number } {
    return z.object({
      refundedFen: z.number().int().nonnegative(),
      reservedFen: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }).parse(
      this.database.driver.prepare(`SELECT
        COALESCE(SUM(CASE WHEN COALESCE(r.outcome, t.outcome) = 'success' THEN t.amount_fen ELSE 0 END), 0) AS refundedFen,
        COALESCE(SUM(CASE WHEN COALESCE(r.outcome, t.outcome) = 'ambiguous' THEN t.amount_fen ELSE 0 END), 0) AS reservedFen,
        1 + COUNT(*) + COUNT(r.refund_id) AS version
        FROM refund_transaction t LEFT JOIN refund_resolution r USING(workspace_id, epoch, refund_id)
        WHERE t.workspace_id = ? AND t.epoch = ? AND t.source_kind = ? AND t.source_id = ?`)
        .get(context.workspaceId, context.epoch, sourceKind, sourceId),
    )
  }

  readRefundBasisBalance(context: RepositoryContext, basisId: string): { refundedFen: number; reservedFen: number } {
    return z.object({ refundedFen: z.number().int().nonnegative(), reservedFen: z.number().int().nonnegative() }).parse(
      this.database.driver.prepare(`SELECT
        COALESCE(SUM(CASE WHEN COALESCE(r.outcome, t.outcome) = 'success' THEN t.amount_fen ELSE 0 END), 0) AS refundedFen,
        COALESCE(SUM(CASE WHEN COALESCE(r.outcome, t.outcome) = 'ambiguous' THEN t.amount_fen ELSE 0 END), 0) AS reservedFen
        FROM refund_transaction t LEFT JOIN refund_resolution r USING(workspace_id, epoch, refund_id)
        WHERE t.workspace_id = ? AND t.epoch = ? AND t.basis_id = ?`)
        .get(context.workspaceId, context.epoch, basisId),
    )
  }

  readRefundSourceBasisBalance(
    context: RepositoryContext,
    sourceKind: z.infer<typeof refundSourceKindSchema>,
    sourceId: string,
    basisId: string,
  ): { refundedFen: number; reservedFen: number } {
    return z.object({ refundedFen: z.number().int().nonnegative(), reservedFen: z.number().int().nonnegative() }).parse(
      this.database.driver.prepare(`SELECT
        COALESCE(SUM(CASE WHEN COALESCE(r.outcome, t.outcome) = 'success' THEN t.amount_fen ELSE 0 END), 0) AS refundedFen,
        COALESCE(SUM(CASE WHEN COALESCE(r.outcome, t.outcome) = 'ambiguous' THEN t.amount_fen ELSE 0 END), 0) AS reservedFen
        FROM refund_transaction t LEFT JOIN refund_resolution r USING(workspace_id, epoch, refund_id)
        WHERE t.workspace_id = ? AND t.epoch = ? AND t.source_kind = ? AND t.source_id = ? AND t.basis_id = ?`)
        .get(context.workspaceId, context.epoch, sourceKind, sourceId, basisId),
    )
  }

  findRefundAttempt(context: RepositoryContext, refundId: string): RefundAttemptRow | undefined {
    const attempt = refundRowSchema.optional().parse(
      this.database.driver.prepare(`${REFUND_SELECT} AND refund.refund_id = ?`)
        .get(context.workspaceId, context.epoch, refundId),
    )
    if (attempt === undefined) return undefined
    const tenders = z.array(paymentTendersSchema.element).parse(
      this.database.driver.prepare(
        'SELECT method, amount_fen AS amountFen FROM refund_tender WHERE workspace_id = ? AND epoch = ? AND refund_id = ? ORDER BY position',
      ).all(context.workspaceId, context.epoch, refundId),
    )
    return { ...attempt, ...(tenders.length === 0 ? {} : { tenders }) }
  }

  listRefundAttempts(
    context: RepositoryContext,
    ownerKind: 'outpatient' | 'inpatient',
    ownerId: string,
  ): RefundAttemptRow[] {
    const rows = z.array(refundRowSchema).parse(
      this.database.driver.prepare(`${REFUND_SELECT} AND refund.owner_kind = ? AND refund.owner_id = ? ORDER BY refund.created_at DESC, refund.refund_id DESC`)
        .all(context.workspaceId, context.epoch, ownerKind, ownerId),
    )
    const tenderRows = z.array(z.object({
      refundId: z.string(),
      method: paymentTendersSchema.element.shape.method,
      amountFen: z.number().int().positive(),
    })).parse(
      this.database.driver.prepare(`SELECT tender.refund_id AS refundId, tender.method, tender.amount_fen AS amountFen
        FROM refund_tender tender JOIN refund_transaction refund USING(workspace_id, epoch, refund_id)
        WHERE refund.workspace_id = ? AND refund.epoch = ? AND refund.owner_kind = ? AND refund.owner_id = ? ORDER BY tender.position`)
        .all(context.workspaceId, context.epoch, ownerKind, ownerId),
    )
    const tenders = new Map<string, z.infer<typeof paymentTendersSchema>>()
    for (const { refundId, ...tender } of tenderRows) {
      const items = tenders.get(refundId) ?? []
      items.push(tender)
      tenders.set(refundId, items)
    }
    return rows.map(attempt => ({
      ...attempt,
      ...(tenders.has(attempt.refundId) ? { tenders: tenders.get(attempt.refundId)! } : {}),
    }))
  }

  listUsedRefundTendersBySource(
    context: RepositoryContext,
    sourceKind: z.infer<typeof refundSourceKindSchema>,
    sourceId: string,
  ) {
    return z.array(paymentTendersSchema.element.extend({ amountFen: z.number().int().positive().safe() })).parse(
      this.database.driver.prepare(`SELECT tender.method, SUM(tender.amount_fen) AS amountFen
        FROM refund_tender tender JOIN refund_transaction refund USING(workspace_id, epoch, refund_id)
        LEFT JOIN refund_resolution resolution USING(workspace_id, epoch, refund_id)
        WHERE refund.workspace_id = ? AND refund.epoch = ? AND refund.source_kind = ? AND refund.source_id = ?
          AND COALESCE(resolution.outcome, refund.outcome) IN ('success', 'ambiguous')
        GROUP BY tender.method`)
        .all(context.workspaceId, context.epoch, sourceKind, sourceId),
    )
  }

  insertRefundTransaction(
    context: RepositoryContext,
    input: {
      refundId: string
      sourceKind: z.infer<typeof refundSourceKindSchema>
      sourceId: string
      basisId: string
      ownerKind: 'outpatient' | 'inpatient'
      ownerId: string
      amountFen: number
      outcome: 'success' | 'declined' | 'ambiguous'
      recoveryOutcome: 'success' | 'declined' | 'ambiguous'
      correlationId: string
      createdAt: string
      tenders: ReadonlyArray<{ method: 'cash' | 'bank-card' | 'mobile'; amountFen: number }>
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO refund_transaction
      (workspace_id, epoch, refund_id, source_kind, source_id, basis_id, owner_kind, owner_id,
        amount_fen, outcome, recovery_outcome, correlation_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.refundId,
        input.sourceKind,
        input.sourceId,
        input.basisId,
        input.ownerKind,
        input.ownerId,
        input.amountFen,
        input.outcome,
        input.recoveryOutcome,
        input.correlationId,
        input.createdAt,
      )
    const insertTender = this.database.driver.prepare('INSERT INTO refund_tender VALUES (?, ?, ?, ?, ?, ?)')
    input.tenders.forEach((tender, position) => {
      insertTender.run(context.workspaceId, context.epoch, input.refundId, tender.method, tender.amountFen, position)
    })
  }

  insertRefundResolution(
    context: RepositoryContext,
    refundId: string,
    outcome: 'success' | 'declined' | 'ambiguous',
    resolvedAt: string,
  ): void {
    this.database.driver.prepare('INSERT INTO refund_resolution(workspace_id, epoch, refund_id, outcome, resolved_at) VALUES (?, ?, ?, ?, ?)')
      .run(context.workspaceId, context.epoch, refundId, outcome, resolvedAt)
  }

  // ── Insurance events & previews ─────────────────────────────────────────────

  listActiveInsuranceEventJsons(context: RepositoryContext, outpatientCaseIds?: readonly string[]): string[] {
    return z.array(z.object({ data_json: z.string() })).parse(
      this.database.driver.prepare(`
        SELECT data_json FROM insurance_event e
        WHERE workspace_id = ? AND epoch = ? AND reverses_id IS NULL
          ${outpatientCaseIds === undefined ? '' : "AND target_kind = 'outpatient' AND target_id IN (SELECT value FROM json_each(?))"}
          AND NOT EXISTS(SELECT 1 FROM insurance_event r
            WHERE r.workspace_id = e.workspace_id AND r.epoch = e.epoch AND r.reverses_id = e.event_id)
      `).all(context.workspaceId, context.epoch, ...(outpatientCaseIds === undefined ? [] : [JSON.stringify(outpatientCaseIds)])),
    ).map(row => row.data_json)
  }

  listActiveInsuranceEventJsonsForTarget(
    context: RepositoryContext,
    targetKind: InsuranceTarget['kind'],
    targetId: string,
  ): string[] {
    return z.array(z.object({ data_json: z.string() })).parse(
      this.database.driver.prepare(`
        SELECT data_json FROM insurance_event e
        WHERE workspace_id = ? AND epoch = ? AND target_kind = ? AND target_id = ?
          AND reverses_id IS NULL
          AND NOT EXISTS(
            SELECT 1 FROM insurance_event r
            WHERE r.workspace_id = e.workspace_id AND r.epoch = e.epoch
              AND r.reverses_id = e.event_id
          )
      `).all(context.workspaceId, context.epoch, targetKind, targetId),
    ).map(row => row.data_json)
  }

  listInsuranceHistoryJsons(context: RepositoryContext, target: InsuranceTarget): string[] {
    return z.array(z.object({ data_json: z.string() })).parse(
      this.database.driver.prepare(
        'SELECT data_json FROM insurance_event WHERE workspace_id = ? AND epoch = ? AND target_kind = ? AND target_id = ? ORDER BY rowid',
      ).all(context.workspaceId, context.epoch, target.kind, target.id),
    ).map(row => row.data_json)
  }

  listInsuranceBalanceEvents(context: RepositoryContext, patientId: string, year: string) {
    return z.array(insuranceEventRowSchema).parse(
      this.database.driver.prepare(
        'SELECT plan_code, target_kind, eligible_delta, fund_delta, account_delta FROM insurance_event WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND year = ? ORDER BY rowid',
      ).all(context.workspaceId, context.epoch, patientId, year),
    )
  }

  listInsuredPatientIds(context: RepositoryContext, patientIds: readonly string[]): ReadonlySet<string> {
    const unique = [...new Set(patientIds)]
    if (unique.length === 0) return new Set()
    const placeholders = unique.map(() => '?').join(', ')
    const rows = z.array(z.object({ patient_id: z.string() })).parse(
      this.database.driver.prepare(`
        SELECT DISTINCT patient_id
        FROM insurance_event
        WHERE workspace_id = ? AND epoch = ? AND patient_id IN (${placeholders})
      `).all(context.workspaceId, context.epoch, ...unique),
    )
    return new Set(rows.map(row => row.patient_id))
  }

  listCompensationInsuranceEventJsons(context: RepositoryContext): string[] {
    return z.array(z.object({ data_json: z.string() })).parse(
      this.database.driver.prepare(
        'SELECT data_json FROM insurance_event WHERE workspace_id = ? AND epoch = ? AND reverses_id IS NOT NULL',
      ).all(context.workspaceId, context.epoch),
    ).map(row => row.data_json)
  }

  findOriginalInsuranceEventJson(context: RepositoryContext, eventId: string): string | undefined {
    return z.object({ data_json: z.string() }).optional().parse(
      this.database.driver.prepare(
        'SELECT data_json FROM insurance_event WHERE workspace_id = ? AND epoch = ? AND event_id = ? AND reverses_id IS NULL',
      ).get(context.workspaceId, context.epoch, eventId),
    )?.data_json
  }

  insertInsurancePreview(
    context: RepositoryContext,
    input: {
      previewId: string
      actorHash: string
      tokenHash: string
      expiresAt: string
      dataJson: string
    },
  ): void {
    this.database.driver.prepare('INSERT INTO insurance_preview VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(context.workspaceId, context.epoch, input.previewId, input.actorHash, input.tokenHash, input.expiresAt, input.dataJson)
  }

  findInsurancePreview(context: RepositoryContext, previewId: string) {
    return insurancePreviewRowSchema.optional().parse(
      this.database.driver.prepare('SELECT actor_hash, token_hash, expires_at, data_json FROM insurance_preview WHERE workspace_id = ? AND epoch = ? AND preview_id = ?')
        .get(context.workspaceId, context.epoch, previewId),
    )
  }

  insertInsuranceEvent(
    context: RepositoryContext,
    input: {
      eventId: string
      patientId: string
      year: string
      planCode: 'employee-v1' | 'resident-v1'
      targetKind: InsuranceTarget['kind']
      targetId: string
      eligibleDelta: number
      fundDelta: number
      accountDelta: number
      reversesId: string | null
      dataJson: string
    },
  ): void {
    this.database.driver.prepare('INSERT INTO insurance_event VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        context.workspaceId,
        context.epoch,
        input.eventId,
        input.patientId,
        input.year,
        input.planCode,
        input.targetKind,
        input.targetId,
        input.eligibleDelta,
        input.fundDelta,
        input.accountDelta,
        input.reversesId,
        input.dataJson,
      )
  }

  // ── Outpatient charges, adjustments, investigation billing, refund previews ─

  listCaseChargesWithAdjustments(context: RepositoryContext, caseId: string): ChargeRecordRow[] {
    return z.array(chargeRecordRowSchema).parse(
      this.database.driver.prepare(`
        SELECT c.charge_item_id, c.case_id, c.total_fen, c.version, c.category, c.status,
          c.source_reference, c.description_zh, c.coverage_json,
          c.total_fen - COALESCE((
            SELECT SUM(adjustment.amount_fen) FROM financial_charge_adjustment adjustment
            WHERE adjustment.workspace_id = c.workspace_id AND adjustment.epoch = c.epoch
              AND adjustment.charge_item_id = c.charge_item_id
          ), 0) AS amount_fen
        FROM charge_record c
        WHERE c.workspace_id = ? AND c.epoch = ? AND c.case_id = ?
        ORDER BY c.created_at, c.charge_id
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  findChargeRecordByItemId(context: RepositoryContext, chargeItemId: string): ChargeRecordRow | undefined {
    return chargeRecordRowSchema.optional().parse(
      this.database.driver.prepare(`
        SELECT c.charge_item_id, c.case_id, c.total_fen, c.version, c.category, c.status,
          c.source_reference, c.description_zh, c.coverage_json,
          c.total_fen - COALESCE((
            SELECT SUM(adjustment.amount_fen) FROM financial_charge_adjustment adjustment
            WHERE adjustment.workspace_id = c.workspace_id AND adjustment.epoch = c.epoch
              AND adjustment.charge_item_id = c.charge_item_id
          ), 0) AS amount_fen
        FROM charge_record c
        WHERE c.workspace_id = ? AND c.epoch = ? AND c.charge_item_id = ?
      `).get(context.workspaceId, context.epoch, chargeItemId),
    )
  }

  listChargesBySourceReference(
    context: RepositoryContext,
    sourceReference: string,
  ): Array<{
    case_id: string
    charge_item_id: string
    total_fen: number
  }> {
    return z.array(z.object({
      case_id: z.string(),
      charge_item_id: z.string(),
      total_fen: z.number().int().nonnegative(),
    })).parse(
      this.database.driver.prepare(`
        SELECT case_id, charge_item_id, total_fen FROM charge_record
        WHERE workspace_id = ? AND epoch = ? AND source_reference = ?
      `).all(context.workspaceId, context.epoch, sourceReference),
    )
  }

  insertChargeRecord(
    context: RepositoryContext,
    input: {
      chargeId: string
      caseId: string
      accountId: string
      chargeItemId: string
      category: string
      sourceReference: string
      descriptionZh: string
      descriptionEn: string
      quantity?: number | undefined
      unitPriceFen: number
      totalFen: number
      createdAt: string
      coverageJson: string | null
    },
  ): void {
    if (input.coverageJson === null) {
      this.database.driver.prepare(`INSERT INTO charge_record (
        workspace_id, epoch, charge_id, case_id, account_id, charge_item_id, category, source_reference,
        description_zh, description_en, quantity, unit_price_fen, total_fen, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'billable', ?)`)
        .run(
          context.workspaceId,
          context.epoch,
          input.chargeId,
          input.caseId,
          input.accountId,
          input.chargeItemId,
          input.category,
          input.sourceReference,
          input.descriptionZh,
          input.descriptionEn,
          input.quantity ?? 1,
          input.unitPriceFen,
          input.totalFen,
          input.createdAt,
        )
      return
    }
    this.database.driver.prepare(`INSERT INTO charge_record (
      workspace_id, epoch, charge_id, case_id, account_id, charge_item_id, category, source_reference,
      description_zh, description_en, quantity, unit_price_fen, total_fen, status, created_at, coverage_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'billable', ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.chargeId,
        input.caseId,
        input.accountId,
        input.chargeItemId,
        input.category,
        input.sourceReference,
        input.descriptionZh,
        input.descriptionEn,
        input.quantity ?? 1,
        input.unitPriceFen,
        input.totalFen,
        input.createdAt,
        input.coverageJson,
      )
  }

  incrementChargeRecordVersion(context: RepositoryContext, chargeItemId: string): void {
    this.database.driver.prepare(
      'UPDATE charge_record SET version = version + 1 WHERE workspace_id = ? AND epoch = ? AND charge_item_id = ?',
    ).run(context.workspaceId, context.epoch, chargeItemId)
  }

  sumFinancialChargeAdjustments(context: RepositoryContext, chargeItemId: string): number {
    return z.object({ amount: z.number().int().nonnegative() }).parse(
      this.database.driver.prepare(
        'SELECT COALESCE(SUM(amount_fen), 0) AS amount FROM financial_charge_adjustment WHERE workspace_id = ? AND epoch = ? AND charge_item_id = ?',
      ).get(context.workspaceId, context.epoch, chargeItemId),
    ).amount
  }

  listFinancialChargeAdjustmentsForCase(context: RepositoryContext, caseId: string) {
    return z.array(z.object({
      adjustmentId: z.string(),
      chargeItemId: z.string(),
      amountFen: z.number(),
      reason: z.string(),
      createdAt: z.string(),
    })).parse(
      this.database.driver.prepare(`SELECT a.adjustment_id AS adjustmentId, a.charge_item_id AS chargeItemId,
        a.amount_fen AS amountFen, a.reason, a.created_at AS createdAt
        FROM financial_charge_adjustment a JOIN charge_record c USING(workspace_id, epoch, charge_item_id)
        WHERE a.workspace_id = ? AND a.epoch = ? AND c.case_id = ? ORDER BY a.created_at, a.adjustment_id`)
        .all(context.workspaceId, context.epoch, caseId),
    )
  }

  insertFinancialChargeAdjustment(
    context: RepositoryContext,
    input: {
      adjustmentId: string
      chargeItemId: string
      amountFen: number
      reason: string
      metadataJson: string
      createdAt: string
    },
  ): void {
    this.database.driver.prepare('INSERT INTO financial_charge_adjustment VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        context.workspaceId,
        context.epoch,
        input.adjustmentId,
        input.chargeItemId,
        input.amountFen,
        input.reason,
        input.metadataJson,
        input.createdAt,
      )
  }

  insertInvestigationBilling(
    context: RepositoryContext,
    input: {
      requestId: string
      caseId: string
      chargeItemId: string
      priceJson: string
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO outpatient_investigation_billing
      (workspace_id, epoch, request_id, case_id, payment_policy, charge_item_id, price_json)
      VALUES (?, ?, ?, ?, 'prepaid-v1', ?, ?)`)
      .run(context.workspaceId, context.epoch, input.requestId, input.caseId, input.chargeItemId, input.priceJson)
  }

  insertReleasedPolicyInvestigationBilling(
    context: RepositoryContext,
    input: {
      requestId: string
      caseId: string
      paymentPolicy: 'external-v1' | 'waived-v1'
      releasedAt: string
      releaseJson: string
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO outpatient_investigation_billing
      (workspace_id, epoch, request_id, case_id, payment_policy, charge_item_id, price_json, released_at, release_json)
      VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.requestId,
        input.caseId,
        input.paymentPolicy,
        input.releasedAt,
        input.releaseJson,
      )
  }

  findInvestigationBilling(context: RepositoryContext, requestId: string): InvestigationBillingStoredRow | undefined {
    return investigationBillingRowSchema.optional().parse(
      this.database.driver.prepare(`
        SELECT billing.request_id, billing.case_id, billing.payment_policy, billing.charge_item_id,
          billing.price_json, billing.released_at, billing.release_json,
          charge.total_fen, charge.version AS charge_version
        FROM outpatient_investigation_billing billing
        LEFT JOIN charge_record charge ON charge.workspace_id = billing.workspace_id AND charge.epoch = billing.epoch
          AND charge.charge_item_id = billing.charge_item_id
        WHERE billing.workspace_id = ? AND billing.epoch = ? AND billing.request_id = ?
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  findInvestigationRequestIdForCharge(context: RepositoryContext, chargeItemId: string): string | undefined {
    return z.object({ request_id: z.string() }).optional().parse(
      this.database.driver.prepare(`
        SELECT request_id FROM outpatient_investigation_billing
        WHERE workspace_id = ? AND epoch = ? AND charge_item_id = ? AND payment_policy = 'prepaid-v1'
      `).get(context.workspaceId, context.epoch, chargeItemId),
    )?.request_id
  }

  listInvestigationBillingByCase(context: RepositoryContext, caseId: string) {
    return z.array(z.object({ request_id: z.string(), charge_item_id: z.string().nullable() })).parse(
      this.database.driver.prepare(
        'SELECT request_id, charge_item_id FROM outpatient_investigation_billing WHERE workspace_id = ? AND epoch = ? AND case_id = ?',
      ).all(context.workspaceId, context.epoch, caseId),
    )
  }

  listPrepaidInvestigationBillingsForCases(context: RepositoryContext, caseIds: readonly string[]) {
    if (caseIds.length === 0) return []
    return z.array(z.object({ request_id: z.string(), case_id: z.string() })).parse(
      this.database.driver.prepare(`
        SELECT request_id, case_id FROM outpatient_investigation_billing
        WHERE workspace_id = ? AND epoch = ? AND payment_policy = 'prepaid-v1'
          AND case_id IN (${caseIds.map(() => '?').join(',')})
      `).all(context.workspaceId, context.epoch, ...caseIds),
    )
  }

  markInvestigationBillingReleased(
    context: RepositoryContext,
    requestId: string,
    releasedAt: string,
    releaseJson: string,
  ): void {
    this.database.driver.prepare(`UPDATE outpatient_investigation_billing SET released_at = ?, release_json = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND released_at IS NULL`)
      .run(releasedAt, releaseJson, context.workspaceId, context.epoch, requestId)
  }

  insertOutpatientRefundPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      paymentId: string
      chargeItemId: string
      amountFen: number
      sourceVersion: number
      chargeVersion: number
      simulatorRule: string
      actorContextHash: string
      tokenHash: string
      expiresAt: string
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO outpatient_refund_preview
      (workspace_id, epoch, preview_id, payment_id, charge_item_id, amount_fen, source_version, charge_version,
        simulator_rule, actor_context_hash, token_hash, expires_at, consumed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.previewId,
        input.paymentId,
        input.chargeItemId,
        input.amountFen,
        input.sourceVersion,
        input.chargeVersion,
        input.simulatorRule,
        input.actorContextHash,
        input.tokenHash,
        input.expiresAt,
      )
  }

  findOutpatientRefundPreview(context: RepositoryContext, previewId: string): OutpatientRefundPreviewRow | undefined {
    return outpatientRefundPreviewRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM outpatient_refund_preview WHERE workspace_id = ? AND epoch = ? AND preview_id = ?',
      ).get(context.workspaceId, context.epoch, previewId),
    )
  }

  markOutpatientRefundPreviewConsumed(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.database.driver.prepare(
      'UPDATE outpatient_refund_preview SET consumed_at = ? WHERE workspace_id = ? AND epoch = ? AND preview_id = ?',
    ).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  // ── Outpatient payments & billing queue ─────────────────────────────────────

  hasBillableNonRegistrationCharge(context: RepositoryContext, caseId: string): boolean {
    return this.database.driver.prepare(`
      SELECT 1 FROM charge_record
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND category != 'registration' AND status = 'billable'
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId) !== undefined
  }

  findChargeRecordStatusAndCategory(
    context: RepositoryContext,
    chargeItemId: string,
  ): { status: string; category: string } | undefined {
    return z.object({ status: z.string(), category: z.string() }).optional().parse(
      this.database.driver.prepare(
        'SELECT status, category FROM charge_record WHERE workspace_id = ? AND epoch = ? AND charge_item_id = ?',
      ).get(context.workspaceId, context.epoch, chargeItemId),
    )
  }

  findOutpatientChargeWithAdjustmentsByItemId(context: RepositoryContext, chargeItemId: string) {
    return z.object({
      charge_id: z.string(),
      charge_item_id: z.string(),
      current_amount_fen: z.number().int().nonnegative(),
      charge_version: z.number().int().positive(),
      category: z.enum(['laboratory', 'imaging', 'pathology', 'examination', 'medication']),
      case_id: z.string(),
      status: z.string(),
      source_reference: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT c.charge_id, c.charge_item_id,
          c.total_fen - COALESCE((
            SELECT SUM(adjustment.amount_fen) FROM financial_charge_adjustment adjustment
            WHERE adjustment.workspace_id = c.workspace_id AND adjustment.epoch = c.epoch
              AND adjustment.charge_item_id = c.charge_item_id
          ), 0) AS current_amount_fen,
          c.version AS charge_version, c.category, c.case_id, c.status, c.source_reference
        FROM charge_record c
        WHERE c.workspace_id = ? AND c.epoch = ? AND c.charge_item_id = ?
      `).get(context.workspaceId, context.epoch, chargeItemId),
    )
  }

  findOutpatientPaymentCharge(
    context: RepositoryContext,
    caseId: string,
    category: 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication',
    chargeItemId: string,
  ) {
    return z.object({
      charge_id: z.string(),
      charge_item_id: z.string(),
      total_fen: z.number().int().nonnegative(),
      version: z.number().int().positive(),
      status: z.string(),
      source_reference: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT charge.charge_id, charge.charge_item_id,
          charge.total_fen - COALESCE((
            SELECT SUM(adjustment.amount_fen) FROM financial_charge_adjustment adjustment
            WHERE adjustment.workspace_id = charge.workspace_id AND adjustment.epoch = charge.epoch
              AND adjustment.charge_item_id = charge.charge_item_id
          ), 0) AS total_fen,
          charge.version, charge.status, charge.source_reference
        FROM charge_record AS charge
        WHERE charge.workspace_id = ? AND charge.epoch = ? AND charge.case_id = ?
          AND charge.category = ? AND charge.charge_item_id = ?
      `).get(context.workspaceId, context.epoch, caseId, category, chargeItemId),
    )
  }

  listBillingCaseCharges(context: RepositoryContext, caseId: string) {
    return z.array(z.object({
      amountFen: z.number().int().nonnegative(),
      category: z.enum(['registration', 'laboratory', 'imaging', 'pathology', 'examination', 'medication']),
      chargeItemId: z.string(),
      chargeVersion: z.number().int().positive(),
      descriptionEn: z.string(),
      descriptionZh: z.string(),
      status: z.string(),
      sourceReference: z.string(),
    })).parse(
      this.database.driver.prepare(`
        SELECT total_fen AS amountFen, category, charge_item_id AS chargeItemId, version AS chargeVersion,
          description_en AS descriptionEn, description_zh AS descriptionZh, status, source_reference AS sourceReference
        FROM charge_record
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        ORDER BY created_at, charge_id
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  listInvestigationBillingChargeMappings(context: RepositoryContext) {
    return z.array(z.object({
      request_id: z.string(),
      charge_item_id: z.string(),
    })).parse(
      this.database.driver.prepare(`
        SELECT request_id, charge_item_id FROM outpatient_investigation_billing
        WHERE workspace_id = ? AND epoch = ? AND charge_item_id IS NOT NULL
      `).all(context.workspaceId, context.epoch),
    )
  }

  listBillingQueuePage(
    context: RepositoryContext,
    input: {
      category: 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication'
      statuses: readonly string[]
      refundChargeIds: readonly string[]
      excludedWithdrawnSourceRefs: readonly string[]
      excludedCancelledChargeItemIds: readonly string[]
      excludedCaseIds: readonly string[]
      page: number
      pageSize: number
    },
  ) {
    const statusPlaceholders = input.statuses.map(() => '?').join(', ')
    const bindings: Array<string | number> = [context.workspaceId, context.epoch, input.category, ...input.statuses]
    let notCancelledClause = ''
    if (input.excludedCancelledChargeItemIds.length > 0) {
      notCancelledClause = ` AND charge.charge_item_id NOT IN (${input.excludedCancelledChargeItemIds.map(() => '?').join(', ')})`
      bindings.push(...input.excludedCancelledChargeItemIds)
    }
    let refundClause = ''
    if (input.refundChargeIds.length > 0) {
      refundClause = ` OR charge.charge_item_id IN (${input.refundChargeIds.map(() => '?').join(', ')})`
      bindings.push(...input.refundChargeIds)
    }
    let withdrawnClause = ''
    if (input.excludedWithdrawnSourceRefs.length > 0) {
      withdrawnClause = ` AND charge.source_reference NOT IN (${input.excludedWithdrawnSourceRefs.map(() => '?').join(', ')})`
      bindings.push(...input.excludedWithdrawnSourceRefs)
    }
    bindings.push(JSON.stringify(input.excludedCaseIds))
    const whereSql = `
      WHERE charge.workspace_id = ? AND charge.epoch = ? AND charge.category = ?
        AND ((charge.status IN (${statusPlaceholders})${notCancelledClause})${refundClause})
        ${withdrawnClause}
        AND charge.case_id NOT IN (SELECT value FROM json_each(?))
    `
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.database.driver.prepare(`SELECT COUNT(*) AS count FROM charge_record AS charge ${whereSql}`).get(...bindings),
    ).count
    const rows = z.array(z.object({
      account_id: z.string(),
      case_id: z.string(),
      category: z.string(),
      charge_item_id: z.string(),
      description_en: z.string(),
      description_zh: z.string(),
      quantity: z.number().int().positive(),
      source_reference: z.string(),
      status: z.string(),
      total_fen: z.number().int().nonnegative(),
      unit_price_fen: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    })).parse(
      this.database.driver.prepare(`
        SELECT account_id, case_id, category, charge_item_id, description_en, description_zh,
          quantity, source_reference, status, total_fen, unit_price_fen, version
        FROM charge_record AS charge
        ${whereSql}
        ORDER BY charge.created_at, charge.charge_id
        LIMIT ? OFFSET ?
      `).all(...bindings, input.pageSize, (input.page - 1) * input.pageSize),
    )
    return { total, rows }
  }

  insertPaymentPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      caseId: string
      category: 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication'
      amountFen: number
      expectedChargeVersion: number
      simulatorRule: string
      tokenHash: string
      expiresAt: string
      tendersJson: string
      actorContextHash: string
      chargeItemId: string
    },
  ): void {
    this.database.driver.prepare(`
      INSERT INTO payment_preview (
        workspace_id, epoch, preview_id, case_id, category, amount_fen,
        expected_charge_version, simulator_rule, token_hash, expires_at, tenders_json, actor_context_hash, charge_item_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.previewId,
      input.caseId,
      input.category,
      input.amountFen,
      input.expectedChargeVersion,
      input.simulatorRule,
      input.tokenHash,
      input.expiresAt,
      input.tendersJson,
      input.actorContextHash,
      input.chargeItemId,
    )
  }

  findPaymentPreviewWithCharge(context: RepositoryContext, previewId: string) {
    return z.object({
      actor_context_hash: z.string(),
      amount_fen: z.number().int().nonnegative(),
      case_id: z.string(),
      category: z.enum(['laboratory', 'imaging', 'pathology', 'examination', 'medication']),
      charge_id: z.string(),
      charge_item_id: z.string(),
      charge_status: z.string(),
      charge_version: z.number().int().positive(),
      consumed_at: z.string().nullable(),
      current_amount_fen: z.number().int().nonnegative(),
      expected_charge_version: z.number().int().positive(),
      expires_at: z.string(),
      preview_id: z.string(),
      simulator_rule: z.string(),
      source_reference: z.string(),
      tenders_json: z.string().nullable(),
      token_hash: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT preview.actor_context_hash, preview.amount_fen, preview.case_id, preview.category,
          preview.consumed_at, preview.expected_charge_version, preview.expires_at,
          preview.preview_id, preview.simulator_rule, preview.tenders_json, preview.token_hash,
          charge.charge_id, charge.charge_item_id, charge.source_reference,
          charge.status AS charge_status, charge.version AS charge_version,
          charge.total_fen - COALESCE((
            SELECT SUM(adjustment.amount_fen) FROM financial_charge_adjustment adjustment
            WHERE adjustment.workspace_id = charge.workspace_id AND adjustment.epoch = charge.epoch
              AND adjustment.charge_item_id = charge.charge_item_id
          ), 0) AS current_amount_fen
        FROM payment_preview AS preview
        JOIN charge_record AS charge
          ON charge.workspace_id = preview.workspace_id
         AND charge.epoch = preview.epoch
         AND charge.case_id = preview.case_id
         AND charge.category = preview.category
         AND charge.charge_item_id = preview.charge_item_id
        WHERE preview.workspace_id = ? AND preview.epoch = ? AND preview.preview_id = ?
      `).get(context.workspaceId, context.epoch, previewId),
    )
  }

  consumePaymentPreview(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.database.driver.prepare(`
      UPDATE payment_preview SET consumed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND preview_id = ? AND consumed_at IS NULL
    `).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  insertMultiChargePaymentPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      caseId: string
      patientId: string
      encounterId: string
      actorContextJson: string
      expectedVersionsJson: string
      snapshotJson: string
      simulatorRule: string
      tokenHash: string
      expiresAt: string
    },
  ): void {
    this.database.driver.prepare(`
      INSERT INTO multi_charge_payment_preview (
        workspace_id, epoch, preview_id, case_id, patient_id, encounter_id, actor_context_json,
        expected_versions_json, snapshot_json, simulator_rule, token_hash, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.previewId,
      input.caseId,
      input.patientId,
      input.encounterId,
      input.actorContextJson,
      input.expectedVersionsJson,
      input.snapshotJson,
      input.simulatorRule,
      input.tokenHash,
      input.expiresAt,
    )
  }

  findMultiChargePaymentPreview(context: RepositoryContext, previewId: string) {
    return z.object({
      actor_context_json: z.string(),
      snapshot_json: z.string(),
      token_hash: z.string(),
      simulator_rule: z.string(),
      expires_at: z.string(),
      consumed_at: z.string().nullable(),
    }).optional().parse(
      this.database.driver.prepare(
        'SELECT actor_context_json, snapshot_json, token_hash, simulator_rule, expires_at, consumed_at FROM multi_charge_payment_preview WHERE workspace_id = ? AND epoch = ? AND preview_id = ?',
      ).get(context.workspaceId, context.epoch, previewId),
    )
  }

  consumeMultiChargePaymentPreview(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.database.driver.prepare(
      'UPDATE multi_charge_payment_preview SET consumed_at = ? WHERE workspace_id = ? AND epoch = ? AND preview_id = ?',
    ).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  updateChargeRecordStatusAndBumpVersion(
    context: RepositoryContext,
    chargeId: string,
    status: string,
  ): void {
    this.database.driver.prepare(`
      UPDATE charge_record SET status = ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND charge_id = ?
    `).run(status, context.workspaceId, context.epoch, chargeId)
  }

  findChargeRecordCaseId(context: RepositoryContext, chargeItemId: string): string | undefined {
    const row = z.object({ case_id: z.string() }).optional().parse(
      this.database.driver.prepare(`
        SELECT case_id FROM charge_record
        WHERE workspace_id = ? AND epoch = ? AND charge_item_id = ?
      `).get(context.workspaceId, context.epoch, chargeItemId),
    )
    return row?.case_id
  }

  findCollectionTransactionScope(
    context: RepositoryContext,
    paymentId: string,
  ): {
    readonly ownerKind: string
    readonly ownerId: string
    readonly patientId: string
    readonly encounterId: string
  } | { readonly allocatedCaseId: string } | undefined {
    const row = z.object({
      owner_kind: z.string(),
      owner_id: z.string(),
      patient_id: z.string(),
      encounter_id: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT owner_kind, owner_id, patient_id, encounter_id
        FROM collection_transaction
        WHERE workspace_id = ? AND epoch = ? AND payment_id = ?
      `).get(context.workspaceId, context.epoch, paymentId),
    )
    if (row !== undefined) {
      return {
        ownerKind: row.owner_kind,
        ownerId: row.owner_id,
        patientId: row.patient_id,
        encounterId: row.encounter_id,
      }
    }
    const alloc = z.object({ case_id: z.string() }).optional().parse(
      this.database.driver.prepare(`
        SELECT case_id FROM outpatient_payment_allocation
        WHERE workspace_id = ? AND epoch = ? AND payment_id = ?
        LIMIT 1
      `).get(context.workspaceId, context.epoch, paymentId),
    )
    return alloc === undefined ? undefined : { allocatedCaseId: alloc.case_id }
  }

  findPaymentPreviewCaseId(context: RepositoryContext, previewId: string): string | undefined {
    const row = z.object({ case_id: z.string() }).optional().parse(
      this.database.driver.prepare(`
        SELECT case_id FROM payment_preview
        WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
      `).get(context.workspaceId, context.epoch, previewId),
    )
    return row?.case_id
  }

  findMultiChargePaymentPreviewScope(
    context: RepositoryContext,
    previewId: string,
  ): { readonly caseId: string; readonly patientId: string; readonly encounterId: string } | undefined {
    const row = z.object({
      case_id: z.string(),
      patient_id: z.string(),
      encounter_id: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT case_id, patient_id, encounter_id
        FROM multi_charge_payment_preview
        WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
      `).get(context.workspaceId, context.epoch, previewId),
    )
    return row === undefined ? undefined : { caseId: row.case_id, patientId: row.patient_id, encounterId: row.encounter_id }
  }

  findInsuranceEventScope(
    context: RepositoryContext,
    eventId: string,
  ): { readonly patientId: string; readonly targetKind: string; readonly targetId: string } | undefined {
    const row = z.object({
      patient_id: z.string(),
      target_kind: z.string(),
      target_id: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT patient_id, target_kind, target_id
        FROM insurance_event
        WHERE workspace_id = ? AND epoch = ? AND event_id = ?
      `).get(context.workspaceId, context.epoch, eventId),
    )
    return row === undefined ? undefined : { patientId: row.patient_id, targetKind: row.target_kind, targetId: row.target_id }
  }

  findOutpatientRefundPreviewScope(
    context: RepositoryContext,
    previewId: string,
  ): { readonly paymentId: string; readonly chargeItemId: string } | undefined {
    const row = z.object({
      payment_id: z.string(),
      charge_item_id: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT payment_id, charge_item_id
        FROM outpatient_refund_preview
        WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
      `).get(context.workspaceId, context.epoch, previewId),
    )
    return row === undefined ? undefined : { paymentId: row.payment_id, chargeItemId: row.charge_item_id }
  }

  findRefundTransactionScope(
    context: RepositoryContext,
    refundId: string,
  ): { readonly ownerKind: string; readonly ownerId: string; readonly sourceKind: string; readonly sourceId: string } | undefined {
    const row = z.object({
      owner_kind: z.string(),
      owner_id: z.string(),
      source_kind: z.string(),
      source_id: z.string(),
    }).optional().parse(
      this.database.driver.prepare(`
        SELECT owner_kind, owner_id, source_kind, source_id
        FROM refund_transaction
        WHERE workspace_id = ? AND epoch = ? AND refund_id = ?
      `).get(context.workspaceId, context.epoch, refundId),
    )
    return row === undefined
      ? undefined
      : { ownerKind: row.owner_kind, ownerId: row.owner_id, sourceKind: row.source_kind, sourceId: row.source_id }
  }
}
