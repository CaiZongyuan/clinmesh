import {
  inpatientPaymentInputSchema,
  inpatientPaymentSchema,
  inpatientRefundInputSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import { surgeryExecutionStageSchema, type SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import type { BillingReservationDependencyRow } from '../ports.ts'

const inpatientPaymentRowSchema = inpatientPaymentSchema.extend({
  adjustment_id: z.string().nullable(),
}).omit({ tenders: true })

const inpatientPaymentPreviewRowSchema = z.object({
  admission_id: z.string(),
  kind: inpatientPaymentSchema.shape.kind,
  amount_fen: z.number(),
  tenders_json: z.string(),
  simulator_rule: inpatientPaymentInputSchema.shape.simulatorRule,
  fingerprint: z.string(),
  token_hash: z.string(),
  actor_hash: z.string(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
  adjustment_id: z.string().nullable(),
})

const inpatientRefundPreviewRowSchema = z.object({
  admission_id: z.string(),
  source_id: z.string(),
  amount_fen: inpatientRefundInputSchema.shape.amountFen,
  simulator_rule: inpatientRefundInputSchema.shape.simulatorRule,
  fingerprint: z.string(),
  token_hash: z.string(),
  actor_hash: z.string(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
})

const financialAdjustmentRowSchema = z.object({
  adjustmentId: z.string(),
  chargeId: z.string(),
  settlementId: z.string(),
  direction: z.enum(['increase', 'decrease']),
  amountFen: z.number().int().positive().safe(),
  reason: z.string(),
  actorId: z.string(),
  practitionerRoleId: z.string(),
  createdAt: z.string(),
})

const financialRefundPreviewRowSchema = z.object({
  admission_id: z.string(),
  input_json: z.string(),
  token_hash: z.string(),
  actor_hash: z.string(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
})

const insuranceAdjustmentCycleRowSchema = z.object({
  adjustmentId: z.string(),
  originalSettlementId: z.string(),
  compensationId: z.string(),
  replacementSettlementId: z.string().nullable(),
})

const materialReservationRowSchema = z.object({
  reservation_id: z.string(),
  request_id: z.string().nullable(),
  surgery_stage: surgeryExecutionStageSchema.default('primary'),
  material_id: z.string(),
  material_display: z.string(),
  catalog_version: z.number(),
  quantity: z.number(),
  price_fen: z.number(),
  status: z.string(),
  consumed_quantity: z.number(),
  version: z.number(),
  release_reason: z.string().nullable(),
  material_use_id: z.string().nullable(),
  reason: z.string(),
  created_at: z.string(),
  material_snapshot_json: z.string().nullable(),
})

const materialEstimateRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  task_id: z.string(),
  admission_id: z.string(),
  request_id: z.string(),
  surgery_stage: surgeryExecutionStageSchema.default('primary'),
  version: z.number().int().positive(),
  context_json: z.string(),
  authorization_operation: z.enum([
    'inpatient.surgery.request',
    'inpatient.surgery.convert-to-pci',
    'inpatient.material-estimate.request',
  ]),
  basis_json: z.string(),
  basis_fingerprint: z.string(),
  status: z.enum(['active', 'cancelled']),
  automatic_pending: z.number(),
  draft_json: z.string().nullable(),
  created_at: z.string(),
})

export type InpatientPaymentDbRow = z.infer<typeof inpatientPaymentRowSchema>
export type InpatientPaymentPreviewRow = z.infer<typeof inpatientPaymentPreviewRowSchema>
export type InpatientRefundPreviewRow = z.infer<typeof inpatientRefundPreviewRowSchema>
export type FinancialAdjustmentDbRow = z.infer<typeof financialAdjustmentRowSchema>
export type MaterialReservationDbRow = z.infer<typeof materialReservationRowSchema>
export type MaterialEstimateDbRow = z.infer<typeof materialEstimateRowSchema>

const INPATIENT_PAYMENT_SELECT = `
  SELECT a.payment_id AS paymentId, a.admission_id AS admissionId,
    CASE WHEN p.purpose = 'inpatient-deposit' THEN 'deposit' ELSE 'supplement' END AS kind,
    p.amount_fen AS amountFen,
    p.outcome AS initialOutcome, COALESCE(r.outcome, p.outcome) AS outcome,
    p.correlation_id AS correlationId,
    p.created_at AS createdAt, r.resolved_at AS resolvedAt,
    CASE WHEN r.payment_id IS NULL THEN 1 ELSE 2 END AS version, a.adjustment_id
  FROM inpatient_payment_allocation a
  JOIN collection_transaction p USING(workspace_id, epoch, payment_id)
  LEFT JOIN collection_resolution r USING(workspace_id, epoch, payment_id)
  WHERE a.workspace_id = ? AND a.epoch = ? AND p.owner_kind = 'inpatient' AND a.preview_id IS NOT NULL
`

/**
 * Inpatient billing repository.
 * Queries ONLY inpatient tables owned by `billing` (never `inpatient_drg_*` or foreign domains).
 */
export class InpatientBillingRepository {
  constructor(readonly database: ClinMeshDatabase) {}

  get inTransaction(): boolean {
    return this.database.driver.inTransaction
  }

  runTransaction<T>(fn: () => T): T {
    return this.database.driver.transaction(fn)()
  }

  beginConsistentRead<T>(fn: () => T): T {
    if (this.database.driver.inTransaction) return fn()
    this.database.driver.exec('BEGIN')
    try {
      const result = fn()
      this.database.driver.exec('COMMIT')
      return result
    } catch (error) {
      if (this.database.driver.inTransaction) this.database.driver.exec('ROLLBACK')
      throw error
    }
  }

  // ── Inpatient charges & deposits ────────────────────────────────────────────

  insertInpatientChargeIfAbsent(
    context: RepositoryContext,
    input: {
      chargeId: string
      admissionId: string
      organizationId: string
      kind: 'bed' | 'medication' | 'service' | 'surgery' | 'material' | 'laboratory' | 'imaging' | 'examination'
      sourceId: string
      serviceDate: string
      amountFen: number
      virtualTime: string
      coverageJson: string | null
    },
  ): boolean {
    const result = this.database.driver.prepare(`INSERT INTO inpatient_charge
      (workspace_id, epoch, charge_id, admission_id, organization_id, kind, source_id, service_date, amount_fen, virtual_time, coverage_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, admission_id, kind, source_id, service_date) DO NOTHING`)
      .run(
        context.workspaceId,
        context.epoch,
        input.chargeId,
        input.admissionId,
        input.organizationId,
        input.kind,
        input.sourceId,
        input.serviceDate,
        input.amountFen,
        input.virtualTime,
        input.coverageJson,
      )
    return result.changes > 0
  }

  findInpatientCharge(context: RepositoryContext, admissionId: string, chargeId: string) {
    return z.object({
      charge_id: z.string(),
      organization_id: z.string(),
      version: z.number(),
      amount_fen: z.number().int().safe(),
      reversal_of: z.string().nullable(),
      coverage_json: z.string().nullable(),
    }).optional().parse(
      this.database.driver.prepare(
        'SELECT charge_id, organization_id, version, amount_fen, reversal_of, coverage_json FROM inpatient_charge WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND charge_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId, chargeId),
    )
  }

  hasInpatientChargeReversal(context: RepositoryContext, chargeId: string): boolean {
    return this.database.driver.prepare(
      'SELECT 1 FROM inpatient_charge WHERE workspace_id = ? AND epoch = ? AND reversal_of = ?',
    ).get(context.workspaceId, context.epoch, chargeId) !== undefined
  }

  insertInpatientChargeReversal(
    context: RepositoryContext,
    input: {
      chargeId: string
      admissionId: string
      organizationId: string
      originalChargeId: string
      serviceDate: string
      amountFen: number
      virtualTime: string
      reason: string
      coverageJson: string | null
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO inpatient_charge
      (workspace_id, epoch, charge_id, admission_id, organization_id, kind, source_id, service_date, amount_fen, virtual_time, reversal_of, reason, coverage_json)
      VALUES (?, ?, ?, ?, ?, 'reversal', ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.chargeId,
        input.admissionId,
        input.organizationId,
        input.originalChargeId,
        input.serviceDate,
        input.amountFen,
        input.virtualTime,
        input.originalChargeId,
        input.reason,
        input.coverageJson,
      )
  }

  listInpatientCharges(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      charge_id: z.string(),
      kind: z.string(),
      source_id: z.string(),
      organization_id: z.string(),
      service_date: z.string(),
      amount_fen: z.number(),
      virtual_time: z.string(),
      version: z.number(),
      reversal_of: z.string().nullable(),
      reason: z.string().nullable(),
    })).parse(
      this.database.driver.prepare(
        'SELECT charge_id, kind, source_id, organization_id, service_date, amount_fen, virtual_time, version, reversal_of, reason FROM inpatient_charge WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY julianday(virtual_time), charge_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listInpatientChargeCoverages(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({ charge_id: z.string(), coverage_json: z.string().nullable() })).parse(
      this.database.driver.prepare(
        'SELECT charge_id, coverage_json FROM inpatient_charge WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertInpatientDeposit(
    context: RepositoryContext,
    transactionId: string,
    admissionId: string,
    amountFen: number,
    recordedAt: string,
  ): void {
    this.database.driver.prepare('INSERT INTO inpatient_deposit VALUES (?, ?, ?, ?, ?, ?)')
      .run(context.workspaceId, context.epoch, transactionId, admissionId, amountFen, recordedAt)
  }

  sumInpatientChargesFen(context: RepositoryContext, admissionId: string): number {
    return z.object({ amount: z.number().int().nonnegative().safe() }).parse(
      this.database.driver.prepare(
        'SELECT COALESCE(SUM(amount_fen), 0) AS amount FROM inpatient_charge WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId),
    ).amount
  }

  sumInpatientDepositsFen(context: RepositoryContext, admissionId: string): number {
    return z.object({ amount: z.number().int().nonnegative().safe() }).parse(
      this.database.driver.prepare(
        'SELECT COALESCE(SUM(amount_fen), 0) AS amount FROM inpatient_deposit WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId),
    ).amount
  }

  listInpatientChargeLookupByKind(
    context: RepositoryContext,
    admissionId: string,
    kind: 'material' | 'medication' | 'service',
  ): Array<{
    source_id: string
    charge_id: string
    version: number
    amount_fen: number
    reversal_id: string | null
  }> {
    return z.array(z.object({
      source_id: z.string(),
      charge_id: z.string(),
      version: z.number(),
      amount_fen: z.number(),
      reversal_id: z.string().nullable(),
    })).parse(
      this.database.driver.prepare(`
        SELECT b.source_id, b.charge_id, b.version, b.amount_fen, r.charge_id AS reversal_id
        FROM inpatient_charge b
        LEFT JOIN inpatient_charge r
          ON r.workspace_id = b.workspace_id
         AND r.epoch = b.epoch
         AND r.reversal_of = b.charge_id
         AND r.admission_id = b.admission_id
        WHERE b.workspace_id = ? AND b.epoch = ? AND b.admission_id = ? AND b.kind = ?
        ORDER BY b.source_id
      `).all(context.workspaceId, context.epoch, admissionId, kind),
    )
  }

  findInpatientChargeReversalId(
    context: RepositoryContext,
    admissionId: string,
    originalChargeId: string,
  ): string | undefined {
    return z.object({ charge_id: z.string() }).optional().parse(
      this.database.driver.prepare(
        'SELECT charge_id FROM inpatient_charge WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND reversal_of = ?',
      ).get(context.workspaceId, context.epoch, admissionId, originalChargeId),
    )?.charge_id
  }

  listInpatientDepositRows(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      transaction_id: z.string(),
      amount_fen: z.number().int().positive().safe(),
      virtual_time: z.string(),
    })).parse(
      this.database.driver.prepare(
        'SELECT transaction_id, amount_fen, virtual_time FROM inpatient_deposit WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY transaction_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listInpatientSettlementTransactionRows(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      transaction_id: z.string(),
      kind: z.enum(['supplement', 'refund']),
      amount_fen: z.number().int().safe(),
      source_deposit_id: z.string().nullable(),
      virtual_time: z.string(),
    })).parse(
      this.database.driver.prepare(
        'SELECT transaction_id, kind, amount_fen, source_deposit_id, virtual_time FROM inpatient_settlement_transaction WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY transaction_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listInpatientSupplementRefundRows(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      refund_id: z.string(),
      source_payment_id: z.string(),
      amount_fen: z.number().int().negative().safe(),
      virtual_time: z.string(),
    })).parse(
      this.database.driver.prepare(
        'SELECT refund_id, source_payment_id, amount_fen, virtual_time FROM inpatient_collection_supplement_refund WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY refund_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  findInpatientSettlementRow(context: RepositoryContext, admissionId: string) {
    return z.object({
      settlement_id: z.string(),
      preview_json: z.string(),
      settled_at: z.string(),
    }).optional().parse(
      this.database.driver.prepare(
        'SELECT settlement_id, preview_json, settled_at FROM inpatient_settlement WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  listInpatientSettlementRawRows(
    context: RepositoryContext,
    admissionId: string,
  ): Array<Record<string, string | number | null>> {
    return z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_settlement WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY settlement_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertInpatientSettlement(
    context: RepositoryContext,
    input: {
      readonly settlementId: string
      readonly admissionId: string
      readonly previewJson: string
      readonly settledAt: string
    },
  ): void {
    this.database.driver.prepare(
      'INSERT INTO inpatient_settlement VALUES (?, ?, ?, ?, ?, ?)',
    ).run(context.workspaceId, context.epoch, input.settlementId, input.admissionId, input.previewJson, input.settledAt)
  }

  insertInpatientSettlementTransaction(
    context: RepositoryContext,
    input: {
      readonly transactionId: string
      readonly admissionId: string
      readonly settlementId: string
      readonly kind: 'supplement' | 'refund'
      readonly amountFen: number
      readonly sourceDepositId: string | null
      readonly virtualTime: string
    },
  ): void {
    this.database.driver.prepare(
      'INSERT INTO inpatient_settlement_transaction VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.transactionId,
      input.admissionId,
      input.settlementId,
      input.kind,
      input.amountFen,
      input.sourceDepositId,
      input.virtualTime,
    )
  }

  insertInpatientSupplementRefund(
    context: RepositoryContext,
    input: {
      readonly refundId: string
      readonly admissionId: string
      readonly settlementId: string
      readonly sourcePaymentId: string
      readonly amountFen: number
      readonly virtualTime: string
    },
  ): void {
    this.database.driver.prepare(
      'INSERT INTO inpatient_collection_supplement_refund VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.refundId,
      input.admissionId,
      input.settlementId,
      input.sourcePaymentId,
      input.amountFen,
      input.virtualTime,
    )
  }

  // ── Inpatient payments & refund previews ────────────────────────────────────

  listInpatientPaymentRows(context: RepositoryContext, admissionId: string, firstOnly = false): InpatientPaymentDbRow[] {
    return z.array(inpatientPaymentRowSchema).parse(
      this.database.driver.prepare(
        `${INPATIENT_PAYMENT_SELECT} AND a.admission_id = ? ${firstOnly ? 'AND a.adjustment_id IS NULL' : ''} ORDER BY p.created_at, a.payment_id`,
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  findInpatientPaymentRow(context: RepositoryContext, paymentId: string): InpatientPaymentDbRow | undefined {
    return inpatientPaymentRowSchema.optional().parse(
      this.database.driver.prepare(`${INPATIENT_PAYMENT_SELECT} AND a.payment_id = ?`)
        .get(context.workspaceId, context.epoch, paymentId),
    )
  }

  listInpatientDepositSources(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      id: z.string(),
      amountFen: z.number().int().positive().safe(),
      createdAt: z.string(),
    })).parse(
      this.database.driver.prepare(`SELECT p.payment_id AS id, p.amount_fen AS amountFen, p.created_at AS createdAt
        FROM inpatient_payment_allocation a JOIN collection_transaction p USING(workspace_id, epoch, payment_id)
        JOIN inpatient_deposit d ON d.workspace_id = a.workspace_id AND d.epoch = a.epoch AND d.transaction_id = a.payment_id AND d.admission_id = a.admission_id
        WHERE a.workspace_id = ? AND a.epoch = ? AND a.admission_id = ? AND p.owner_kind = 'inpatient' AND p.purpose = 'inpatient-deposit'`)
        .all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertInpatientPaymentPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      admissionId: string
      kind: 'deposit' | 'supplement'
      amountFen: number
      tendersJson: string
      simulatorRule: string
      fingerprint: string
      tokenHash: string
      actorHash: string
      expiresAt: string
      adjustmentId: string | null
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO inpatient_payment_preview
      (workspace_id, epoch, preview_id, admission_id, kind, amount_fen, tenders_json, simulator_rule,
        fingerprint, token_hash, actor_hash, expires_at, adjustment_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.previewId,
        input.admissionId,
        input.kind,
        input.amountFen,
        input.tendersJson,
        input.simulatorRule,
        input.fingerprint,
        input.tokenHash,
        input.actorHash,
        input.expiresAt,
        input.adjustmentId,
      )
  }

  findInpatientPaymentPreview(context: RepositoryContext, previewId: string): InpatientPaymentPreviewRow | undefined {
    return inpatientPaymentPreviewRowSchema.optional().parse(
      this.database.driver.prepare('SELECT * FROM inpatient_payment_preview WHERE workspace_id = ? AND epoch = ? AND preview_id = ?')
        .get(context.workspaceId, context.epoch, previewId),
    )
  }

  insertInpatientPaymentAllocation(
    context: RepositoryContext,
    paymentId: string,
    admissionId: string,
    previewId: string | null,
    adjustmentId: string | null,
  ): void {
    this.database.driver.prepare('INSERT INTO inpatient_payment_allocation VALUES (?, ?, ?, ?, ?, ?)')
      .run(context.workspaceId, context.epoch, paymentId, admissionId, previewId, adjustmentId)
  }

  markInpatientPaymentPreviewConsumed(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.database.driver.prepare(
      'UPDATE inpatient_payment_preview SET consumed_at = ? WHERE workspace_id = ? AND epoch = ? AND preview_id = ? AND consumed_at IS NULL',
    ).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  insertInpatientRefundPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      admissionId: string
      sourceKind: string
      sourceId: string
      amountFen: number
      simulatorRule: string
      fingerprint: string
      tokenHash: string
      actorHash: string
      expiresAt: string
    },
  ): void {
    this.database.driver.prepare('INSERT INTO inpatient_refund_preview VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(
        context.workspaceId,
        context.epoch,
        input.previewId,
        input.admissionId,
        input.sourceKind,
        input.sourceId,
        input.amountFen,
        input.simulatorRule,
        input.fingerprint,
        input.tokenHash,
        input.actorHash,
        input.expiresAt,
      )
  }

  findInpatientRefundPreview(context: RepositoryContext, previewId: string): InpatientRefundPreviewRow | undefined {
    return inpatientRefundPreviewRowSchema.optional().parse(
      this.database.driver.prepare('SELECT * FROM inpatient_refund_preview WHERE workspace_id = ? AND epoch = ? AND preview_id = ?')
        .get(context.workspaceId, context.epoch, previewId),
    )
  }

  markInpatientRefundPreviewConsumed(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.database.driver.prepare(
      'UPDATE inpatient_refund_preview SET consumed_at = ? WHERE workspace_id = ? AND epoch = ? AND preview_id = ?',
    ).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  // ── Post-settlement financial & insurance adjustments ───────────────────────

  listInpatientFinancialAdjustments(context: RepositoryContext, admissionId: string): FinancialAdjustmentDbRow[] {
    return z.array(financialAdjustmentRowSchema).parse(
      this.database.driver.prepare(`SELECT adjustment_id AS adjustmentId, charge_id AS chargeId,
        settlement_id AS settlementId, amount_fen AS amountFen, direction, reason,
        actor_id AS actorId, practitioner_role_id AS practitionerRoleId, created_at AS createdAt
        FROM inpatient_financial_adjustment WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY created_at, adjustment_id`)
        .all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listInpatientFinancialAdjustmentsByRowOrder(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      adjustment_id: z.string(),
      charge_id: z.string(),
      direction: z.enum(['increase', 'decrease']),
      amount_fen: z.number().int(),
    })).parse(
      this.database.driver.prepare(
        'SELECT adjustment_id, charge_id, direction, amount_fen FROM inpatient_financial_adjustment WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY rowid',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  hasInpatientFinancialAdjustment(context: RepositoryContext, admissionId: string, adjustmentId: string): boolean {
    return this.database.driver.prepare(
      'SELECT 1 FROM inpatient_financial_adjustment WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND adjustment_id = ?',
    ).get(context.workspaceId, context.epoch, admissionId, adjustmentId) !== undefined
  }

  insertInpatientFinancialAdjustment(
    context: RepositoryContext,
    input: {
      adjustmentId: string
      admissionId: string
      chargeId: string
      settlementId: string
      amountFen: number
      direction: 'increase' | 'decrease'
      reason: string
      actorId: string
      practitionerRoleId: string | undefined
      createdAt: string
    },
  ): void {
    this.database.driver.prepare('INSERT INTO inpatient_financial_adjustment VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        context.workspaceId,
        context.epoch,
        input.adjustmentId,
        input.admissionId,
        input.chargeId,
        input.settlementId,
        input.amountFen,
        input.direction,
        input.reason,
        input.actorId,
        input.practitionerRoleId,
        input.createdAt,
      )
  }

  insertInpatientFinancialRefundPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      admissionId: string
      inputJson: string
      tokenHash: string
      actorHash: string
      expiresAt: string
    },
  ): void {
    this.database.driver.prepare('INSERT INTO inpatient_financial_refund_preview VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(
        context.workspaceId,
        context.epoch,
        input.previewId,
        input.admissionId,
        input.inputJson,
        input.tokenHash,
        input.actorHash,
        input.expiresAt,
      )
  }

  findInpatientFinancialRefundPreview(context: RepositoryContext, previewId: string) {
    return financialRefundPreviewRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_financial_refund_preview WHERE workspace_id = ? AND epoch = ? AND preview_id = ?',
      ).get(context.workspaceId, context.epoch, previewId),
    )
  }

  markInpatientFinancialRefundPreviewConsumed(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.database.driver.prepare(
      'UPDATE inpatient_financial_refund_preview SET consumed_at = ? WHERE workspace_id = ? AND epoch = ? AND preview_id = ?',
    ).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  listInpatientInsuranceAdjustmentCycles(context: RepositoryContext, admissionId: string) {
    return z.array(insuranceAdjustmentCycleRowSchema).parse(
      this.database.driver.prepare(`SELECT adjustment_id AS adjustmentId,
        original_settlement_id AS originalSettlementId, compensation_id AS compensationId,
        replacement_id AS replacementSettlementId FROM inpatient_insurance_adjustment
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY rowid`)
        .all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertInpatientInsuranceAdjustment(
    context: RepositoryContext,
    adjustmentId: string,
    admissionId: string,
    originalSettlementId: string,
    compensationId: string,
  ): void {
    this.database.driver.prepare('INSERT INTO inpatient_insurance_adjustment VALUES (?, ?, ?, ?, ?, ?, NULL)')
      .run(context.workspaceId, context.epoch, adjustmentId, admissionId, originalSettlementId, compensationId)
  }

  insertInpatientInsuranceAdjustmentPreview(
    context: RepositoryContext,
    previewId: string,
    adjustmentId: string,
  ): void {
    this.database.driver.prepare('INSERT INTO inpatient_insurance_adjustment_preview VALUES (?, ?, ?, ?)')
      .run(context.workspaceId, context.epoch, previewId, adjustmentId)
  }

  hasInpatientInsuranceAdjustmentPreview(
    context: RepositoryContext,
    previewId: string,
    adjustmentId: string,
  ): boolean {
    return this.database.driver.prepare(
      'SELECT 1 FROM inpatient_insurance_adjustment_preview WHERE workspace_id = ? AND epoch = ? AND preview_id = ? AND adjustment_id = ?',
    ).get(context.workspaceId, context.epoch, previewId, adjustmentId) !== undefined
  }

  updateInpatientInsuranceAdjustmentReplacement(
    context: RepositoryContext,
    adjustmentId: string,
    replacementId: string,
  ): void {
    this.database.driver.prepare(
      'UPDATE inpatient_insurance_adjustment SET replacement_id = ? WHERE workspace_id = ? AND epoch = ? AND adjustment_id = ?',
    ).run(replacementId, context.workspaceId, context.epoch, adjustmentId)
  }

  // ── Inpatient material reservations ─────────────────────────────────────────

  listMaterialReservations(context: RepositoryContext, admissionId: string): MaterialReservationDbRow[] {
    return z.array(materialReservationRowSchema).parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY created_at, reservation_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listMaterialReservationDependencies(context: RepositoryContext, admissionId: string): BillingReservationDependencyRow[] {
    return z.array(z.object({
      reservation_id: z.string(),
      status: z.string(),
      quantity: z.number(),
      consumed_quantity: z.number(),
      version: z.number(),
    })).parse(
      this.database.driver.prepare(
        'SELECT reservation_id, status, quantity, consumed_quantity, version FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY reservation_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listActiveReservedMaterialsForProjection(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      reservation_id: z.string(),
      request_id: z.string().nullable(),
      surgery_stage: surgeryExecutionStageSchema.default('primary'),
      material_display: z.string(),
      quantity: z.number(),
      price_fen: z.number(),
    })).parse(
      this.database.driver.prepare(
        "SELECT reservation_id, request_id, surgery_stage, material_display, quantity - consumed_quantity quantity, price_fen FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status = 'reserved' AND quantity > consumed_quantity ORDER BY created_at, reservation_id",
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listActiveStageReservations(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ) {
    return z.array(z.object({
      reservation_id: z.string(),
      version: z.number(),
      consumed_quantity: z.number(),
    })).parse(
      this.database.driver.prepare(
        "SELECT reservation_id, version, consumed_quantity FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ? AND surgery_stage = ? AND status = 'reserved' ORDER BY created_at, reservation_id",
      ).all(context.workspaceId, context.epoch, admissionId, requestId, stage),
    )
  }

  findMaterialReservationStatus(context: RepositoryContext, admissionId: string, reservationId: string) {
    return z.object({ status: z.string(), version: z.number() }).optional().parse(
      this.database.driver.prepare(
        'SELECT status, version FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND reservation_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId, reservationId),
    )
  }

  insertMaterialReservation(
    context: RepositoryContext,
    input: {
      reservationId: string
      admissionId: string
      requestId: string | null
      surgeryStage: SurgeryExecutionStage
      materialId: string
      catalogVersion: number
      materialDisplay: string
      priceFen: number
      quantity: number
      reason: string
      actorId: string
      practitionerRoleId: string | undefined
      createdAt: string
      materialSnapshotJson: string
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO inpatient_material_reservation
      (workspace_id, epoch, reservation_id, admission_id, request_id, surgery_stage, material_id, catalog_version,
        material_display, price_fen, quantity, status, reason, actor_id, practitioner_role_id, created_at, material_snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.reservationId,
        input.admissionId,
        input.requestId,
        input.surgeryStage,
        input.materialId,
        input.catalogVersion,
        input.materialDisplay,
        input.priceFen,
        input.quantity,
        input.reason,
        input.actorId,
        input.practitionerRoleId,
        input.createdAt,
        input.materialSnapshotJson,
      )
  }

  releaseMaterialReservationVersioned(
    context: RepositoryContext,
    reservationId: string,
    version: number,
    releaseReason: string,
  ): void {
    this.database.driver.prepare(
      "UPDATE inpatient_material_reservation SET status = 'released', release_reason = ?, version = version + 1 WHERE workspace_id = ? AND epoch = ? AND reservation_id = ? AND version = ? AND status = 'reserved'",
    ).run(releaseReason, context.workspaceId, context.epoch, reservationId, version)
  }

  releaseMaterialReservation(
    context: RepositoryContext,
    reservationId: string,
    releaseReason: string,
  ): void {
    this.database.driver.prepare(
      "UPDATE inpatient_material_reservation SET status = 'released', version = version + 1, release_reason = ? WHERE workspace_id = ? AND epoch = ? AND reservation_id = ? AND status = 'reserved'",
    ).run(releaseReason, context.workspaceId, context.epoch, reservationId)
  }

  listActiveRequestReservations(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
  ): Array<{ reservation_id: string; version: number }> {
    return z.array(z.object({ reservation_id: z.string(), version: z.number() })).parse(
      this.database.driver.prepare(
        "SELECT reservation_id, version FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ? AND status = 'reserved' ORDER BY created_at, reservation_id",
      ).all(context.workspaceId, context.epoch, admissionId, requestId),
    )
  }

  listActiveStageReservationQuantities(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ): Array<{ reservation_id: string; quantity: number }> {
    return z.array(z.object({ reservation_id: z.string(), quantity: z.number() })).parse(
      this.database.driver.prepare(
        "SELECT reservation_id, quantity FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ? AND surgery_stage = ? AND status = 'reserved'",
      ).all(context.workspaceId, context.epoch, admissionId, requestId, stage),
    )
  }

  findMaterialReservation(
    context: RepositoryContext,
    admissionId: string,
    reservationId: string,
  ): MaterialReservationDbRow | undefined {
    return materialReservationRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND reservation_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId, reservationId),
    )
  }

  findMaterialReservationById(
    context: RepositoryContext,
    reservationId: string,
  ): MaterialReservationDbRow | undefined {
    return materialReservationRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND reservation_id = ?',
      ).get(context.workspaceId, context.epoch, reservationId),
    )
  }

  listMaterialReservationSnapshots(
    context: RepositoryContext,
    admissionId: string,
  ): Array<{ reservation_id: string; material_snapshot_json: string | null }> {
    return z.array(z.object({
      reservation_id: z.string(),
      material_snapshot_json: z.string().nullable(),
    })).parse(
      this.database.driver.prepare(
        'SELECT reservation_id, material_snapshot_json FROM inpatient_material_reservation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY reservation_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  consumeMaterialReservationVersioned(
    context: RepositoryContext,
    input: {
      readonly reservationId: string
      readonly expectedVersion: number
      readonly consumedQuantity: number
      readonly status: string
      readonly materialUseId: string | null
    },
  ): void {
    this.database.driver.prepare(`
      UPDATE inpatient_material_reservation
      SET consumed_quantity = ?, version = version + 1, status = ?, material_use_id = ?
      WHERE workspace_id = ? AND epoch = ? AND reservation_id = ? AND version = ?
    `).run(
      input.consumedQuantity,
      input.status,
      input.materialUseId,
      context.workspaceId,
      context.epoch,
      input.reservationId,
      input.expectedVersion,
    )
  }

  restoreMaterialReservationVersioned(
    context: RepositoryContext,
    input: {
      readonly reservationId: string
      readonly expectedVersion: number
      readonly quantity: number
      readonly released: boolean
      readonly fallbackReleaseReason: string
    },
  ): void {
    this.database.driver.prepare(`
      UPDATE inpatient_material_reservation
      SET consumed_quantity = consumed_quantity - ?,
          version = version + 1,
          status = ?,
          material_use_id = NULL,
          release_reason = CASE WHEN ? THEN COALESCE(release_reason, ?) ELSE release_reason END
      WHERE workspace_id = ? AND epoch = ? AND reservation_id = ? AND version = ?
    `).run(
      input.quantity,
      input.released ? 'released' : 'reserved',
      input.released ? 1 : 0,
      input.fallbackReleaseReason,
      context.workspaceId,
      context.epoch,
      input.reservationId,
      input.expectedVersion,
    )
  }

  finalizeMaterialReservationVersioned(
    context: RepositoryContext,
    input: {
      readonly reservationId: string
      readonly expectedVersion: number
      readonly releaseReason: string
    },
  ): void {
    this.database.driver.prepare(`
      UPDATE inpatient_material_reservation
      SET status = CASE WHEN consumed_quantity = quantity THEN 'replaced' ELSE 'released' END,
          release_reason = ?,
          version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND reservation_id = ? AND version = ?
    `).run(
      input.releaseReason,
      context.workspaceId,
      context.epoch,
      input.reservationId,
      input.expectedVersion,
    )
  }

  // ── Inpatient material estimates & plan confirmations ───────────────────────

  listMaterialEstimates(context: RepositoryContext, admissionId?: string): MaterialEstimateDbRow[] {
    return z.array(materialEstimateRowSchema).parse(
      this.database.driver.prepare(`SELECT * FROM inpatient_material_estimate
        WHERE workspace_id = ? AND epoch = ? ${admissionId === undefined ? '' : 'AND admission_id = ?'}
        ORDER BY created_at, task_id`)
        .all(context.workspaceId, context.epoch, ...(admissionId === undefined ? [] : [admissionId])),
    )
  }

  findMaterialEstimateByTaskId(taskId: string): MaterialEstimateDbRow | undefined {
    return materialEstimateRowSchema.optional().parse(
      this.database.driver.prepare('SELECT * FROM inpatient_material_estimate WHERE task_id = ?').get(taskId),
    )
  }

  listActiveMaterialEstimateDrafts(context: RepositoryContext, admissionId: string) {
    return z.array(z.object({
      request_id: z.string(),
      surgery_stage: surgeryExecutionStageSchema.default('primary'),
      draft_json: z.string(),
    })).parse(
      this.database.driver.prepare(`
        SELECT request_id, surgery_stage, draft_json FROM inpatient_material_estimate
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status = 'active' AND draft_json IS NOT NULL
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  findMaterialEstimateDraftAndStatus(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ) {
    return z.object({ draft_json: z.string().nullable(), status: z.enum(['active', 'cancelled']) }).optional().parse(
      this.database.driver.prepare(`
        SELECT draft_json, status FROM inpatient_material_estimate
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ? AND surgery_stage = ?
      `).get(context.workspaceId, context.epoch, admissionId, requestId, stage),
    )
  }

  findActiveMaterialEstimateIdForStage(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ) {
    return z.object({ task_id: z.string(), version: z.number() }).optional().parse(
      this.database.driver.prepare(
        "SELECT task_id, version FROM inpatient_material_estimate WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ? AND surgery_stage = ? AND status = 'active'",
      ).get(context.workspaceId, context.epoch, admissionId, requestId, stage),
    )
  }

  listPendingAutomaticMaterialEstimates(workspaceId?: string, epoch?: string): MaterialEstimateDbRow[] {
    return z.array(materialEstimateRowSchema).parse(
      this.database.driver.prepare(`SELECT * FROM inpatient_material_estimate
        WHERE automatic_pending = 1 AND status = 'active' ${workspaceId === undefined ? '' : 'AND workspace_id = ? AND epoch = ?'}`)
        .all(...(workspaceId === undefined ? [] : [workspaceId, epoch ?? ''])),
    )
  }

  insertMaterialEstimate(
    context: RepositoryContext,
    input: {
      taskId: string
      admissionId: string
      requestId: string
      surgeryStage: SurgeryExecutionStage
      contextJson: string
      authorizationOperation: MaterialEstimateDbRow['authorization_operation']
      basisJson: string
      basisFingerprint: string
      createdAt: string
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO inpatient_material_estimate
      (workspace_id, epoch, task_id, admission_id, request_id, surgery_stage, version, context_json,
        authorization_operation, basis_json, basis_fingerprint, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'active', ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.taskId,
        input.admissionId,
        input.requestId,
        input.surgeryStage,
        input.contextJson,
        input.authorizationOperation,
        input.basisJson,
        input.basisFingerprint,
        input.createdAt,
      )
  }

  markMaterialEstimateQueued(
    context: RepositoryContext,
    taskId: string,
    version: number,
    basisJson: string,
    basisFingerprint: string,
  ): void {
    this.database.driver.prepare(
      'UPDATE inpatient_material_estimate SET automatic_pending = 0, basis_json = ?, basis_fingerprint = ? WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND version = ?',
    ).run(basisJson, basisFingerprint, context.workspaceId, context.epoch, taskId, version)
  }

  cancelMaterialEstimateVersioned(context: RepositoryContext, taskId: string, version: number): void {
    this.database.driver.prepare(
      "UPDATE inpatient_material_estimate SET status = 'cancelled', automatic_pending = 0, version = version + 1 WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND version = ?",
    ).run(context.workspaceId, context.epoch, taskId, version)
  }

  updateMaterialEstimateRequest(
    context: RepositoryContext,
    input: {
      taskId: string
      version: number
      contextJson: string
      authorizationOperation: MaterialEstimateDbRow['authorization_operation']
      basisJson: string
      basisFingerprint: string
      status: 'active' | 'cancelled'
      automaticPending: 0 | 1
    },
  ): void {
    this.database.driver.prepare(`UPDATE inpatient_material_estimate
      SET version = version + 1, context_json = ?, authorization_operation = ?, basis_json = ?, basis_fingerprint = ?, status = ?, automatic_pending = ?
      WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND version = ?`)
      .run(
        input.contextJson,
        input.authorizationOperation,
        input.basisJson,
        input.basisFingerprint,
        input.status,
        input.automaticPending,
        context.workspaceId,
        context.epoch,
        input.taskId,
        input.version,
      )
  }

  updateMaterialEstimateDraft(context: RepositoryContext, taskId: string, draftJson: string): void {
    this.database.driver.prepare(
      'UPDATE inpatient_material_estimate SET draft_json = ? WHERE workspace_id = ? AND epoch = ? AND task_id = ?',
    ).run(draftJson, context.workspaceId, context.epoch, taskId)
  }

  listMaterialPlanConfirmationJsons(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ): string[] {
    return z.array(z.object({ snapshot_json: z.string() })).parse(
      this.database.driver.prepare(`SELECT snapshot_json
        FROM inpatient_material_plan_confirmation
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ? AND surgery_stage = ?
        ORDER BY draft_revision DESC`)
        .all(context.workspaceId, context.epoch, admissionId, requestId, stage),
    ).map(row => row.snapshot_json)
  }

  insertMaterialPlanConfirmation(
    context: RepositoryContext,
    input: {
      admissionId: string
      requestId: string
      confirmationId: string
      estimateId: string
      draftRevision: number
      snapshotJson: string
      surgeryStage: SurgeryExecutionStage
    },
  ): void {
    this.database.driver.prepare(`INSERT INTO inpatient_material_plan_confirmation
      (workspace_id, epoch, admission_id, request_id, confirmation_id, estimate_id, draft_revision, snapshot_json, surgery_stage)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        input.admissionId,
        input.requestId,
        input.confirmationId,
        input.estimateId,
        input.draftRevision,
        input.snapshotJson,
        input.surgeryStage,
      )
  }
}
