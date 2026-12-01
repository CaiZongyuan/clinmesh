import { createHash, randomBytes } from 'node:crypto'
import {
  inpatientPaymentConfirmInputSchema,
  inpatientPaymentInputSchema,
  inpatientPaymentPreviewResponseSchema,
  inpatientPaymentRecoverInputSchema,
  inpatientPaymentResponseSchema,
  inpatientPaymentSchema,
  inpatientPaymentsSchema,
  inpatientRefundConfirmInputSchema,
  inpatientRefundInputSchema,
  inpatientRefundPreviewResponseSchema,
  inpatientRefundRecoverInputSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import type { inpatientFinancialSchema } from '@clinmesh/contracts/inpatient-finance'
import { refundAttemptSchema, refundResponseSchema } from '@clinmesh/contracts/refunds'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandExecutor } from '../../../kernel/index.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import {
  BillingError,
  type BillingInpatientContextPort,
  type BillingSimulatorPort,
} from '../ports.ts'
import type { InsuranceService } from './insurance-service.ts'
import { resolvePaymentChannel } from './payment-channel.ts'
import type { PaymentCollection } from './payment-collection.ts'
import type { RefundLedger, RefundSource } from './refund-ledger.ts'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const rowSchema = inpatientPaymentSchema.extend({ adjustment_id: z.string().nullable() })

function publicAttempt(raw: z.infer<typeof rowSchema>) {
  const { adjustment_id: _adjustment, ...row } = raw
  return row
}

export const firstSettlementBasis = (admissionId: string) => `first-settlement:${admissionId}`

export interface InpatientPaymentsOptions {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly simulator: BillingSimulatorPort
  readonly commands: CommandExecutor
  readonly collections: PaymentCollection
  readonly refunds: RefundLedger
  readonly insurance: InsuranceService
  readonly readFinancialAdjustmentsSnapshot?: (context: ActorContext, admissionId: string) => z.infer<typeof inpatientFinancialSchema>
}

/** Owns inpatient funding; first settlement remains a separate clinical-owner gate. */
export class InpatientPayments {
  readonly refunds: RefundLedger
  readonly collections: PaymentCollection
  readonly #repository: InpatientBillingRepository
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #simulator: BillingSimulatorPort
  readonly #commands: CommandExecutor
  readonly #insurance: InsuranceService
  #readFinancialAdjustmentsSnapshot: ((context: ActorContext, admissionId: string) => z.infer<typeof inpatientFinancialSchema>) | undefined

  constructor(options: InpatientPaymentsOptions) {
    this.#repository = options.repository
    this.#inpatientContext = options.inpatientContext
    this.#simulator = options.simulator
    this.#commands = options.commands
    this.collections = options.collections
    this.refunds = options.refunds
    this.#insurance = options.insurance
    this.#readFinancialAdjustmentsSnapshot = options.readFinancialAdjustmentsSnapshot
  }

  attachFinancialAdjustmentsReader(
    reader: (context: ActorContext, admissionId: string) => z.infer<typeof inpatientFinancialSchema>,
  ): void {
    this.#readFinancialAdjustmentsSnapshot = reader
  }

  #rows(context: ActorContext, admissionId: string, firstOnly = false) {
    return this.#repository.listInpatientPaymentRows(context, admissionId, firstOnly).map(row => (
      rowSchema.parse({ ...row, tenders: this.collections.tenders(context, row.paymentId) })
    ))
  }

  #attempts(context: ActorContext, admissionId: string, firstOnly = false) {
    return this.#rows(context, admissionId, firstOnly).map(publicAttempt)
  }

  adjustmentAttempts(context: ActorContext, admissionId: string) {
    return this.#rows(context, admissionId).flatMap(row => (
      row.adjustment_id === null ? [] : [{ ...publicAttempt(row), adjustmentId: row.adjustment_id }]
    ))
  }

  sources(context: ActorContext, admissionId: string): Array<RefundSource & { createdAt: string }> {
    const attempts = this.#attempts(context, admissionId)
    const tenders = new Map(attempts.map(attempt => [attempt.paymentId, attempt.tenders]))
    const deposits = this.#repository.listInpatientDepositSources(context, admissionId).map(row => ({
      ...row,
      kind: 'inpatient-deposit' as const,
      ...(tenders.has(row.id) ? { tenders: tenders.get(row.id)! } : {}),
    }))
    const supplements = attempts
      .filter(payment => payment.kind === 'supplement' && payment.outcome === 'success')
      .map(payment => ({
        kind: 'inpatient-supplement' as const,
        id: payment.paymentId,
        amountFen: payment.amountFen,
        createdAt: payment.createdAt,
        tenders: payment.tenders,
      }))
    return [...deposits, ...supplements]
  }

  read(context: ActorContext, admissionId: string) {
    // Commands use this calculation within their existing business transaction.
    if (this.#repository.inTransaction) return this.#statement(context, admissionId)
    let result: z.infer<typeof inpatientPaymentsSchema>
    try {
      result = this.#statement(context, admissionId)
    } catch (error) {
      try { this.#commands.auditRead(context, 'inpatient.payment.read', { admissionId }, 'failed') }
      catch { /* Preserve the original read rejection if its audit cannot be stored. */ }
      throw error
    }
    this.#commands.auditRead(context, 'inpatient.payment.read', { admissionId }, 'success')
    return result
  }

  #statement(context: ActorContext, admissionId: string) {
    this.#inpatientContext.assertReadRole(context, ['cashier'])
    return this.snapshot(context, admissionId)
  }

  snapshot(context: ActorContext, admissionId: string) {
    const admission = this.#inpatientContext.readAdmissionBinding(context, admissionId)
    const rows = this.#rows(context, admissionId)
    const payments = rows.filter(row => row.adjustment_id === null).map(publicAttempt)
    const laterIds = new Set(rows.filter(row => row.adjustment_id !== null).map(row => row.paymentId))
    const sources = this.sources(context, admissionId)
      .filter(source => !laterIds.has(source.id))
      .map(source => ({ ...source, ...this.refunds.balance(context, source) }))
    const refunds = this.firstRefunds(context, admissionId)
    const refundedFen = refunds.filter(refund => refund.outcome === 'success').reduce((sum, refund) => sum + refund.amountFen, 0)
    const depositFen = sources.filter(source => source.kind === 'inpatient-deposit').reduce((sum, source) => sum + source.amountFen, 0)
    const supplementFen = sources.filter(source => source.kind === 'inpatient-supplement').reduce((sum, source) => sum + source.amountFen, 0)
    // Keep original attempts readable while a changed insurance source awaits review.
    // New funding still validates the full settlement snapshot in fingerprint().
    const settled = admission.financialStatus === 'settled' ? this.#inpatientContext.readDischargeSnapshot(context, admissionId) : undefined
    const patientFen = settled === undefined
      ? this.#insurance.validAllocation(context, { kind: 'inpatient', id: admissionId })?.patientFen
        ?? this.#inpatientContext.readOrderChargeFacts(context, admissionId).chargesFen
      : settled.insurance?.patientFen ?? settled.chargesFen
    return inpatientPaymentsSchema.parse({
      admissionId,
      payments,
      depositFen,
      supplementFen,
      refundedFen,
      remainingFen: patientFen - depositFen - supplementFen + refundedFen,
      sources,
      refunds,
      pendingCount: payments.filter(payment => payment.outcome === 'ambiguous').length
        + refunds.filter(refund => refund.outcome === 'ambiguous').length,
    })
  }

  outstandingFen(context: ActorContext, admissionId: string): number | null {
    const admission = this.#inpatientContext.readAdmissionBinding(context, admissionId)
    if (admission.financialStatus === 'settled') {
      if (this.#readFinancialAdjustmentsSnapshot === undefined) return null
      const current = this.#readFinancialAdjustmentsSnapshot(context, admissionId)
      if (current.reservedFen + current.reservedCollectFen > 0 || current.insurance?.ready === false) return null
      return current.remainingCollectFen
    }
    const current = this.snapshot(context, admissionId)
    if (current.pendingCount > 0) return null
    const target = { kind: 'inpatient' as const, id: admissionId }
    const allocation = this.#insurance.validAllocation(context, target)
    if (allocation !== undefined && hash(this.#insurance.options.readSource(context, target)) !== allocation.sourceFingerprint) return null
    return Math.max(0, current.remainingFen)
  }

  firstRefunds(context: ActorContext, admissionId: string) {
    return this.refunds.attempts(context, 'inpatient', admissionId).filter(attempt => attempt.basisId === firstSettlementBasis(admissionId))
  }

  pendingCount(context: ActorContext, admissionId: string): number {
    return this.#attempts(context, admissionId, true).filter(payment => payment.outcome === 'ambiguous').length
      + this.firstRefunds(context, admissionId).filter(refund => refund.outcome === 'ambiguous').length
  }

  fundingFingerprint(context: ActorContext, admissionId: string): string | undefined {
    const payments = this.#attempts(context, admissionId, true)
    const refunds = this.firstRefunds(context, admissionId)
    return payments.length === 0 && refunds.length === 0 ? undefined : hash({ payments, refunds })
  }

  fingerprint(context: ActorContext, admissionId: string): string {
    return hash({
      snapshot: this.#inpatientContext.readDischargeSnapshot(context, admissionId),
      payments: this.#attempts(context, admissionId),
      refunds: this.refunds.attempts(context, 'inpatient', admissionId),
    })
  }

  #assertCollectible(context: ActorContext, admissionId: string) {
    const admission = this.#inpatientContext.admissionBinding(context, admissionId)
    this.#inpatientContext.assertNotArchived(context, admissionId)
    if (admission.financialStatus !== 'open') {
      throw new BillingError('INPATIENT_ACCOUNT_SETTLED', '首次结算已完成，不能追加预交金或补缴')
    }
    if (this.read(context, admissionId).pendingCount > 0) {
      throw new BillingError('INPATIENT_FUNDS_PENDING', '请先查询原收款结果，不得重复收款')
    }
    return admission
  }

  /** Low-level seams require the owning Command transaction and caller's admission policy. */
  recordPreview(context: ActorContext, input: z.infer<typeof inpatientPaymentInputSchema> & { fingerprint: string; adjustmentId?: string }) {
    const previewId = uuidv7()
    const commitToken = randomBytes(32).toString('hex')
    const expiresAt = new Date(Date.now() + 300_000).toISOString()
    const plan = resolvePaymentChannel(this.#simulator, context, input.simulatorRule)
    this.#repository.insertInpatientPaymentPreview(context, {
      previewId,
      admissionId: input.admissionId,
      kind: input.kind,
      amountFen: input.amountFen,
      tendersJson: JSON.stringify(input.tenders),
      simulatorRule: input.simulatorRule,
      fingerprint: input.fingerprint,
      tokenHash: hash(commitToken),
      actorHash: hash(context),
      expiresAt,
      adjustmentId: input.adjustmentId ?? null,
    })
    return {
      admissionId: input.admissionId,
      previewId,
      commitToken,
      kind: input.kind,
      amountFen: input.amountFen,
      tenders: input.tenders,
      expectedOutcome: plan.outcome,
      expiresAt,
      fingerprint: input.fingerprint,
    }
  }

  reviewedPreview(context: ActorContext, previewId: string, commitToken: string) {
    const preview = this.#repository.findInpatientPaymentPreview(context, previewId)
    if (
      preview === undefined
      || preview.consumed_at !== null
      || preview.token_hash !== hash(commitToken)
      || preview.actor_hash !== hash(context)
      || Date.parse(preview.expires_at) <= Date.now()
    ) {
      throw new BillingError('INPATIENT_PAYMENT_PREVIEW_STALE', '收款预览失效，请重新预览并审阅')
    }
    return preview
  }

  recordAttempt(context: ActorContext, input: z.infer<typeof inpatientPaymentInputSchema> & { previewId: string; adjustmentId?: string }) {
    const now = this.#inpatientContext.virtualTime(context)
    const payment = this.collections.create(context, {
      owner: { kind: 'inpatient', id: input.admissionId },
      purpose: input.kind === 'deposit' ? 'inpatient-deposit' : 'inpatient-supplement',
      ...input,
      createdAt: now,
    })
    const id = payment.paymentId
    this.#repository.insertInpatientPaymentAllocation(context, id, input.admissionId, input.previewId, input.adjustmentId ?? null)
    this.#repository.markInpatientPaymentPreviewConsumed(context, input.previewId, now)
    if (payment.outcome === 'success' && input.kind === 'deposit') {
      this.#repository.insertInpatientDeposit(context, id, input.admissionId, input.amountFen, now)
    }
    return publicAttempt(this.attempt(context, id)!)
  }

  preview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPaymentInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.payment.preview',
      expectedVersions: {},
      dataSchema: inpatientPaymentPreviewResponseSchema.shape.data,
      authorize: () => this.#inpatientContext.assertRole(context, ['cashier']),
    }, () => {
      const admission = this.#assertCollectible(context, input.admissionId)
      if (input.kind === 'supplement' && (admission.status !== 'departed' || input.amountFen > this.read(context, input.admissionId).remainingFen)) {
        throw new BillingError('INPATIENT_FUNDS_CONFLICT', '补缴须在已出区后且不能超过当前差额')
      }
      const data = this.recordPreview(context, { ...input, fingerprint: this.fingerprint(context, input.admissionId) })
      return { data, effects: [{ kind: 'created' as const, reference: `InpatientPaymentPreview/${data.previewId}`, versionId: '1' }] }
    })
  }

  confirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPaymentConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.payment.confirm',
      expectedVersions: {},
      dataSchema: inpatientPaymentResponseSchema.shape.data,
      authorize: () => this.#inpatientContext.assertRole(context, ['cashier']),
    }, () => {
      this.#assertCollectible(context, input.admissionId)
      const preview = this.reviewedPreview(context, input.previewId, input.commitToken)
      if (preview.admission_id !== input.admissionId || preview.adjustment_id !== null || preview.fingerprint !== this.fingerprint(context, input.admissionId)) {
        throw new BillingError('INPATIENT_PAYMENT_PREVIEW_STALE', '收款预览失效，请重新预览并审阅')
      }
      const data = this.recordAttempt(context, {
        admissionId: input.admissionId,
        previewId: input.previewId,
        kind: preview.kind,
        amountFen: preview.amount_fen,
        tenders: JSON.parse(preview.tenders_json),
        simulatorRule: preview.simulator_rule,
      })
      return {
        data,
        effects: [
          { kind: 'created' as const, reference: `InpatientPayment/${data.paymentId}`, versionId: '1' },
          ...(data.outcome === 'success' && data.kind === 'deposit'
            ? [{ kind: 'created' as const, reference: `InpatientDeposit/${data.paymentId}`, versionId: '1' }]
            : []),
        ],
      }
    })
  }

  /** Registration's reviewed cash instruction retains its existing amount policy. */
  recordRegistrationDeposit(context: ActorContext, admissionId: string, amountFen: number): string {
    const now = this.#inpatientContext.virtualTime(context)
    const payment = this.collections.create(context, {
      owner: { kind: 'inpatient', id: admissionId },
      purpose: 'inpatient-deposit',
      previewId: `registration:${admissionId}`,
      amountFen,
      tenders: [{ method: 'cash', amountFen }],
      simulatorRule: 'success',
      createdAt: now,
    })
    this.#repository.insertInpatientPaymentAllocation(context, payment.paymentId, admissionId, null, null)
    this.#repository.insertInpatientDeposit(context, payment.paymentId, admissionId, amountFen, now)
    return payment.paymentId
  }

  recover(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPaymentRecoverInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.payment.recover',
      expectedVersions: {},
      dataSchema: inpatientPaymentResponseSchema.shape.data,
      authorize: () => this.#inpatientContext.assertRole(context, ['cashier']),
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId)
      this.#inpatientContext.assertNotArchived(context, input.admissionId)
      const attempt = this.attempt(context, input.paymentId)
      if (attempt === undefined || attempt.admissionId !== input.admissionId || attempt.adjustment_id !== null) {
        throw new BillingError('INPATIENT_PAYMENT_CONFLICT', '原首次收款不存在')
      }
      const data = this.recoverAttempt(context, input.paymentId, input.expectedPaymentVersion)
      return {
        data,
        effects: data.version === attempt.version
          ? []
          : [
              { kind: 'created' as const, reference: `InpatientPaymentResolution/${input.paymentId}`, versionId: '1' },
              ...(data.outcome === 'success' && data.kind === 'deposit'
                ? [{ kind: 'created' as const, reference: `InpatientDeposit/${input.paymentId}`, versionId: '1' }]
                : []),
            ],
      }
    })
  }

  attempt(context: ActorContext, paymentId: string) {
    const raw = this.#repository.findInpatientPaymentRow(context, paymentId)
    if (raw === undefined) return undefined
    return rowSchema.parse({ ...raw, tenders: this.collections.tenders(context, paymentId) })
  }

  recoverAttempt(context: ActorContext, paymentId: string, expectedVersion: number) {
    const attempt = this.attempt(context, paymentId)
    if (attempt === undefined || attempt.version !== expectedVersion) {
      throw new BillingError('INPATIENT_PAYMENT_CONFLICT', '原收款不存在或版本已变化')
    }
    const now = this.#inpatientContext.virtualTime(context)
    const result = this.collections.recover(context, paymentId, expectedVersion, now)
    if (result.changed && result.payment.outcome === 'success' && attempt.kind === 'deposit') {
      this.#repository.insertInpatientDeposit(context, paymentId, attempt.admissionId, attempt.amountFen, now)
    }
    return publicAttempt(this.attempt(context, paymentId)!)
  }

  #refundSource(context: ActorContext, admissionId: string, sourceId: string) {
    const source = this.sources(context, admissionId).find(item => item.id === sourceId)
    if (source === undefined) {
      throw new BillingError('INPATIENT_FUNDS_CONFLICT', '原成功入款不属于本次住院')
    }
    return source
  }

  #assertRefundable(context: ActorContext, input: z.infer<typeof inpatientRefundInputSchema>) {
    const admission = this.#assertCollectible(context, input.admissionId)
    const statement = this.read(context, input.admissionId)
    const source = this.#refundSource(context, input.admissionId, input.sourceId)
    if (admission.status !== 'departed' || input.amountFen > -statement.remainingFen || input.amountFen > this.refunds.balance(context, source).refundableFen) {
      throw new BillingError('INPATIENT_FUNDS_CONFLICT', '退款须在已出区后且不超过应退差额及原款可退余额')
    }
    return source
  }

  refundPreview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientRefundInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.refund.preview',
      expectedVersions: {},
      dataSchema: inpatientRefundPreviewResponseSchema.shape.data,
      authorize: () => this.#inpatientContext.assertRole(context, ['cashier']),
    }, () => {
      const source = this.#assertRefundable(context, input)
      const previewId = uuidv7()
      const commitToken = randomBytes(32).toString('hex')
      const expiresAt = new Date(Date.now() + 300_000).toISOString()
      const plan = resolvePaymentChannel(this.#simulator, context, input.simulatorRule)
      this.#repository.insertInpatientRefundPreview(context, {
        previewId,
        admissionId: input.admissionId,
        sourceKind: source.kind,
        sourceId: source.id,
        amountFen: input.amountFen,
        simulatorRule: input.simulatorRule,
        fingerprint: this.fingerprint(context, input.admissionId),
        tokenHash: hash(commitToken),
        actorHash: hash(context),
        expiresAt,
      })
      return {
        data: {
          admissionId: input.admissionId,
          previewId,
          commitToken,
          sourceId: source.id,
          sourceKind: source.kind,
          amountFen: input.amountFen,
          expectedOutcome: plan.outcome,
          expiresAt,
        },
        effects: [{ kind: 'created' as const, reference: `InpatientRefundPreview/${previewId}`, versionId: '1' }],
      }
    })
  }

  refundConfirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientRefundConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.refund.confirm',
      expectedVersions: {},
      dataSchema: refundResponseSchema.shape.data,
      authorize: () => this.#inpatientContext.assertRole(context, ['cashier']),
    }, () => {
      const preview = this.#repository.findInpatientRefundPreview(context, input.previewId)
      if (
        preview === undefined
        || preview.admission_id !== input.admissionId
        || preview.consumed_at !== null
        || preview.token_hash !== hash(input.commitToken)
        || preview.actor_hash !== hash(context)
        || Date.parse(preview.expires_at) <= Date.now()
        || preview.fingerprint !== this.fingerprint(context, input.admissionId)
      ) {
        throw new BillingError('INPATIENT_PAYMENT_PREVIEW_STALE', '退款预览失效，请重新预览并审阅')
      }
      const source = this.#assertRefundable(context, {
        admissionId: input.admissionId,
        sourceId: preview.source_id,
        amountFen: preview.amount_fen,
        simulatorRule: preview.simulator_rule,
      })
      const now = this.#inpatientContext.virtualTime(context)
      const data = this.refunds.create(context, {
        source,
        basisId: firstSettlementBasis(input.admissionId),
        ownerKind: 'inpatient',
        ownerId: input.admissionId,
        amountFen: preview.amount_fen,
        simulatorRule: preview.simulator_rule,
        createdAt: now,
      })
      this.#repository.markInpatientRefundPreviewConsumed(context, input.previewId, now)
      return { data, effects: [{ kind: 'created' as const, reference: `RefundTransaction/${data.refundId}`, versionId: '1' }] }
    })
  }

  refundRecover(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientRefundRecoverInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.refund.recover',
      expectedVersions: {},
      dataSchema: refundResponseSchema.shape.data,
      authorize: () => this.#inpatientContext.assertRole(context, ['cashier']),
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId)
      this.#inpatientContext.assertNotArchived(context, input.admissionId)
      const attempt = this.refunds.attempt(context, input.refundId)
      if (attempt === undefined || attempt.ownerKind !== 'inpatient' || attempt.ownerId !== input.admissionId || attempt.basisId !== firstSettlementBasis(input.admissionId)) {
        throw new BillingError('INPATIENT_FUNDS_CONFLICT', '原首次退款不存在或不属于本次住院')
      }
      this.#refundSource(context, input.admissionId, attempt.sourceId)
      const data = this.refunds.recover(context, input.refundId, input.expectedRefundVersion, this.#inpatientContext.virtualTime(context))
      return {
        data,
        effects: data.version === attempt.version ? [] : [{ kind: 'created' as const, reference: `RefundResolution/${data.refundId}`, versionId: '1' }],
      }
    })
  }

  /** Legacy settle is itself the human-reviewed default cash instruction until an independent attempt exists. */
  prepareFirstSettlement(context: ActorContext, admissionId: string): void {
    const statement = this.read(context, admissionId)
    if (statement.pendingCount > 0) {
      throw new BillingError('INPATIENT_FUNDS_PENDING', '资金结果未查明，不能封账或清床')
    }
    if (statement.payments.length === 0 && statement.refunds.length === 0 && statement.remainingFen !== 0) {
      if (!refundAttemptSchema.shape.amountFen.safeParse(Math.abs(statement.remainingFen)).success) {
        throw new BillingError('INPATIENT_FUNDS_REQUIRED', '默认现金结清超过单笔1000万元上限，请分次办理收退款后重新预览结算')
      }
      if (statement.remainingFen > 0) {
        const input = {
          admissionId,
          kind: 'supplement' as const,
          amountFen: statement.remainingFen,
          tenders: [{ method: 'cash' as const, amountFen: statement.remainingFen }],
          simulatorRule: 'success' as const,
        }
        const preview = this.recordPreview(context, { ...input, fingerprint: this.fingerprint(context, admissionId) })
        this.recordAttempt(context, { ...input, previewId: preview.previewId })
      } else {
        let remaining = -statement.remainingFen
        for (const source of this.sources(context, admissionId)) {
          const amount = Math.min(remaining, this.refunds.balance(context, source).refundableFen)
          if (amount > 0) {
            this.refunds.create(context, {
              source,
              basisId: firstSettlementBasis(admissionId),
              ownerKind: 'inpatient',
              ownerId: admissionId,
              amountFen: amount,
              simulatorRule: 'success',
              createdAt: this.#inpatientContext.virtualTime(context),
            })
          }
          remaining -= amount
        }
      }
    }
    if (this.read(context, admissionId).remainingFen !== 0) {
      throw new BillingError('INPATIENT_FUNDS_REQUIRED', '请先按当前差额完成收退款，再重新预览结算')
    }
  }
}
