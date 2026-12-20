import { createHash, randomUUID } from 'node:crypto'
import {
  inpatientPaymentConfirmInputSchema,
  inpatientPaymentPreviewResponseSchema,
  inpatientPaymentRecoverInputSchema,
  inpatientPaymentResponseSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import {
  inpatientFinancialAdjustmentInputSchema,
  inpatientFinancialPaymentPreviewInputSchema,
  inpatientFinancialRefundConfirmInputSchema,
  inpatientFinancialRefundPreviewInputSchema,
  inpatientFinancialRefundPreviewResponseSchema,
  inpatientFinancialRefundRecoverInputSchema,
  inpatientFinancialResponseSchema,
  inpatientFinancialSchema,
} from '@clinmesh/contracts/inpatient-finance'
import { refundResponseSchema } from '@clinmesh/contracts/refunds'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import type { ActorContext, CommandExecutor } from '../../../kernel/index.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import {
  BillingError,
  type BillingContextPort,
  type BillingInpatientContextPort,
  type BillingSimulatorPort,
} from '../ports.ts'
import type { InpatientPayments } from './inpatient-payments.ts'
import { resolvePaymentChannel } from './payment-channel.ts'
import type { RefundLedger } from './refund-ledger.ts'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export type InpatientInsuranceProjection = z.infer<typeof inpatientFinancialSchema>['insurance']

export interface InpatientFinancialAdjustmentsOptions {
  readonly repository: InpatientBillingRepository
  readonly contextPort: BillingContextPort
  readonly inpatientContext: BillingInpatientContextPort
  readonly simulator: BillingSimulatorPort
  readonly commands: CommandExecutor
  readonly ledger: RefundLedger
  readonly payments: InpatientPayments
  readonly readInsuranceProjection?: (context: ActorContext, admissionId: string) => InpatientInsuranceProjection
}

/** Later financial changes never mutate the first settlement or the clinical/record owners. */
export class InpatientFinancialAdjustments {
  readonly ledger: RefundLedger
  readonly #repository: InpatientBillingRepository
  readonly #contextPort: BillingContextPort
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #simulator: BillingSimulatorPort
  readonly #commands: CommandExecutor
  readonly #payments: InpatientPayments
  #readInsuranceProjection: ((context: ActorContext, admissionId: string) => InpatientInsuranceProjection) | undefined

  constructor(options: InpatientFinancialAdjustmentsOptions) {
    this.ledger = options.ledger
    this.#repository = options.repository
    this.#contextPort = options.contextPort
    this.#inpatientContext = options.inpatientContext
    this.#simulator = options.simulator
    this.#commands = options.commands
    this.#payments = options.payments
    this.#readInsuranceProjection = options.readInsuranceProjection
  }

  attachInsuranceProjectionReader(
    reader: (context: ActorContext, admissionId: string) => InpatientInsuranceProjection,
  ): void {
    this.#readInsuranceProjection = reader
  }

  authorize(context: ActorContext): void {
    this.#inpatientContext.assertReadRole(context, ['cashier'])
    const status = this.#contextPort.readScenarioRunStatus(context)
    if (status === 'closed' || (status === 'completed' && context.agentGrantId !== undefined)) {
      throw new BillingError('INPATIENT_FINANCIAL_CONTEXT_FORBIDDEN', '当前场景不允许新的财务更正', 403)
    }
  }

  snapshot(context: ActorContext, admissionId: string): z.infer<typeof inpatientFinancialSchema> {
    const admission = this.#inpatientContext.readAdmissionBinding(context, admissionId)
    if (admission.financialStatus !== 'settled' || !['departed', 'cleared'].includes(admission.status)) {
      throw new BillingError('INPATIENT_FINANCIAL_SETTLEMENT_REQUIRED', '首次结算完成后才能办理后续财务更正')
    }
    const frozen = this.#inpatientContext.readDischargeSnapshot(context, admissionId)
    if (frozen.settlement === undefined) {
      throw new BillingError('INPATIENT_FINANCIAL_SETTLEMENT_REQUIRED', '缺少首次冻结结算')
    }
    const rows = this.#repository.listInpatientFinancialAdjustments(context, admissionId)
    const adjustmentIds = new Set(rows.map(row => row.adjustmentId))
    const refunds = this.ledger.attempts(context, 'inpatient', admissionId).filter(refund => adjustmentIds.has(refund.basisId))
    const payments = this.#payments.adjustmentAttempts(context, admissionId)
    const adjustments = rows.map(row => {
      const balance = this.ledger.basisBalance(context, row.adjustmentId)
      const collectedFen = payments
        .filter(payment => payment.adjustmentId === row.adjustmentId && payment.outcome === 'success')
        .reduce((sum, payment) => sum + payment.amountFen, 0)
      const reservedCollectFen = payments
        .filter(payment => payment.adjustmentId === row.adjustmentId && payment.outcome === 'ambiguous')
        .reduce((sum, payment) => sum + payment.amountFen, 0)
      return {
        ...row,
        ...balance,
        collectedFen,
        reservedCollectFen,
        offsetFen: 0,
        remainingFen: row.amountFen - balance.refundedFen - collectedFen,
        status: 'pending' as 'pending' | 'unknown' | 'completed',
      }
    })
    const insurance = this.#readInsuranceProjection?.(context, admissionId)
    // Uninsured opposing corrections offset outstanding charges; unresolved money stays reserved.
    if (insurance === undefined) {
      for (const decrease of adjustments.filter(row => row.direction === 'decrease')) {
        for (const increase of adjustments.filter(row => row.direction === 'increase')) {
          const offset = Math.min(decrease.remainingFen - decrease.reservedFen, increase.remainingFen - increase.reservedCollectFen)
          decrease.offsetFen += offset
          increase.offsetFen += offset
          decrease.remainingFen -= offset
          increase.remainingFen -= offset
        }
      }
      for (const row of adjustments) {
        row.status = row.reservedFen + row.reservedCollectFen > 0 ? 'unknown' : row.remainingFen === 0 ? 'completed' : 'pending'
      }
    }
    const charges = frozen.charges.map(charge => {
      const adjustedFen = rows.filter(row => row.chargeId === charge.id && row.direction === 'decrease').reduce((sum, row) => sum + row.amountFen, 0)
      const addedFen = rows.filter(row => row.chargeId === charge.id && row.direction === 'increase').reduce((sum, row) => sum + row.amountFen, 0)
      return {
        chargeId: charge.id,
        label: charge.label,
        originalFen: charge.amountFen,
        adjustedFen,
        addedFen,
        currentFen: charge.amountFen + addedFen - adjustedFen,
      }
    })
    const currentChargesFen = charges.reduce((sum, charge) => sum + charge.currentFen, 0)
    const sources = this.#payments.sources(context, admissionId).map(source => ({
      sourceKind: source.kind,
      sourceId: source.id,
      amountFen: source.amountFen,
      ...this.ledger.balance(context, source),
    }))
    const refundedFen = refunds.filter(refund => refund.outcome === 'success').reduce((sum, refund) => sum + refund.amountFen, 0)
    const reservedFen = refunds.filter(refund => refund.outcome === 'ambiguous').reduce((sum, refund) => sum + refund.amountFen, 0)
    const frozenFundsFen = frozen.transactions.reduce((sum, transaction) => sum + transaction.amountFen, 0)
    const collectedFen = payments.filter(payment => payment.outcome === 'success').reduce((sum, payment) => sum + payment.amountFen, 0)
    const reservedCollectFen = payments.filter(payment => payment.outcome === 'ambiguous').reduce((sum, payment) => sum + payment.amountFen, 0)
    const currentFundsFen = frozenFundsFen + collectedFen - refundedFen
    const patientFen = insurance?.active?.patientFen ?? insurance?.original.patientFen ?? currentChargesFen
    const remainingRefundFen = insurance !== undefined && !insurance.ready ? 0 : Math.max(0, currentFundsFen - patientFen)
    const remainingCollectFen = insurance !== undefined && !insurance.ready ? 0 : Math.max(0, patientFen - currentFundsFen)
    if (insurance !== undefined) {
      for (const row of adjustments) {
        const latest = row === adjustments.at(-1)
        row.remainingFen = latest ? remainingRefundFen + remainingCollectFen : 0
        row.status = row.reservedFen + row.reservedCollectFen > 0
          ? 'unknown'
          : latest && (!insurance.ready || row.remainingFen > 0)
            ? 'pending'
            : 'completed'
      }
    }
    const data = {
      admissionId,
      status: admission.status,
      recordStatus: admission.recordStatus,
      firstSettlement: frozen.settlement,
      charges,
      adjustments,
      sources,
      refunds,
      payments,
      frozenChargesFen: frozen.settlement.chargesFen,
      currentChargesFen,
      ...(insurance !== undefined ? { insurance } : {}),
      frozenFundsFen,
      currentFundsFen,
      remainingRefundFen,
      remainingCollectFen,
      reservedFen,
      reservedCollectFen,
    }
    return inpatientFinancialSchema.parse({ ...data, fingerprint: hash(data) })
  }

  read(context: ActorContext, admissionId: string) {
    let result: z.infer<typeof inpatientFinancialSchema>
    try {
      this.#inpatientContext.assertReadRole(context, ['cashier', 'medical-records'])
      result = this.#repository.beginConsistentRead(() => this.snapshot(context, admissionId))
    } catch (error) {
      try { this.#commands.auditRead(context, 'inpatient.financial.read', { admissionId }, 'failed') }
      catch { /* Preserve the original read rejection if its audit cannot be stored. */ }
      throw error
    }
    this.#commands.auditRead(context, 'inpatient.financial.read', { admissionId }, 'success')
    return result
  }

  adjust(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialAdjustmentInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.adjust',
      expectedVersions: {},
      dataSchema: inpatientFinancialResponseSchema.shape.data,
      authorize: () => {
        this.authorize(context)
        this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      const snapshot = this.snapshot(context, input.admissionId)
      if (snapshot.insurance !== undefined && (!snapshot.insurance.ready || snapshot.remainingCollectFen + snapshot.remainingRefundFen + snapshot.reservedCollectFen + snapshot.reservedFen > 0)) {
        throw new BillingError('INPATIENT_INSURANCE_CORRECTION_PENDING', '请先完成当前医保更正和患者资金差额')
      }
      if (snapshot.fingerprint !== input.expectedFingerprint) {
        throw new BillingError('INPATIENT_FINANCIAL_PREVIEW_STALE', '账目或资金已变化，请重新审阅财务差异')
      }
      const charge = snapshot.charges.find(item => item.chargeId === input.chargeId)
      const facts = this.#inpatientContext.readOrderChargeFacts(context, input.admissionId)
      if (
        charge === undefined
        || charge.originalFen <= 0
        || facts.charges.some(item => item.reversalOf === input.chargeId)
        || (input.direction === 'decrease' && input.amountFen > charge.currentFen)
      ) {
        throw new BillingError('INPATIENT_FINANCIAL_AMOUNT_CONFLICT', '冲减须关联有效原费用且不超过剩余金额')
      }
      const id = uuidv7()
      this.#repository.insertInpatientFinancialAdjustment(context, {
        adjustmentId: id,
        admissionId: input.admissionId,
        chargeId: input.chargeId,
        settlementId: snapshot.firstSettlement.id,
        amountFen: input.amountFen,
        direction: input.direction,
        reason: input.reason,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        createdAt: this.#inpatientContext.virtualTime(context),
      })
      return {
        data: this.snapshot(context, input.admissionId),
        effects: [{ kind: 'created' as const, reference: `InpatientFinancialAdjustment/${id}`, versionId: '1' }],
      }
    })
  }

  #assertFundsResolved(snapshot: z.infer<typeof inpatientFinancialSchema>): void {
    if (snapshot.reservedFen + snapshot.reservedCollectFen > 0) {
      throw new BillingError('INPATIENT_FUNDS_PENDING', '请先查询原收退款尝试，查明未知资金结果')
    }
  }

  #collectBasis(context: ActorContext, input: z.infer<typeof inpatientFinancialPaymentPreviewInputSchema>) {
    const snapshot = this.snapshot(context, input.admissionId)
    this.#assertFundsResolved(snapshot)
    if (snapshot.fingerprint !== input.expectedFingerprint) {
      throw new BillingError('INPATIENT_FINANCIAL_PREVIEW_STALE', '账目或资金已变化，请重新审阅财务差异')
    }
    const adjustment = snapshot.adjustments.find(item => item.adjustmentId === input.adjustmentId)
    if (
      adjustment === undefined
      || (snapshot.insurance !== undefined
        ? !snapshot.insurance.ready || snapshot.adjustments.at(-1)?.adjustmentId !== adjustment.adjustmentId
        : adjustment.direction !== 'increase')
      || (snapshot.insurance === undefined && input.amountFen > adjustment.remainingFen)
      || input.amountFen > snapshot.remainingCollectFen
    ) {
      throw new BillingError('INPATIENT_FINANCIAL_AMOUNT_CONFLICT', '补收超过本次费用补计依据或当前待收差额')
    }
    return snapshot
  }

  paymentPreview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialPaymentPreviewInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.payment.preview',
      expectedVersions: {},
      dataSchema: inpatientPaymentPreviewResponseSchema.shape.data,
      authorize: () => {
        this.authorize(context)
        this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      this.#collectBasis(context, input)
      const data = this.#payments.recordPreview(context, { ...input, kind: 'supplement', fingerprint: input.expectedFingerprint })
      return { data, effects: [{ kind: 'created' as const, reference: `InpatientPaymentPreview/${data.previewId}`, versionId: '1' }] }
    })
  }

  paymentConfirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPaymentConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.payment.confirm',
      expectedVersions: {},
      dataSchema: inpatientPaymentResponseSchema.shape.data,
      authorize: () => {
        this.authorize(context)
        this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      const preview = this.#payments.reviewedPreview(context, input.previewId, input.commitToken)
      if (preview.admission_id !== input.admissionId || preview.adjustment_id === null || preview.kind !== 'supplement') {
        throw new BillingError('INPATIENT_FINANCIAL_PREVIEW_STALE', '原补收预览不属于本次后续财务更正')
      }
      const reviewed = inpatientFinancialPaymentPreviewInputSchema.parse({
        admissionId: input.admissionId,
        adjustmentId: preview.adjustment_id,
        amountFen: preview.amount_fen,
        tenders: JSON.parse(preview.tenders_json),
        simulatorRule: preview.simulator_rule,
        expectedFingerprint: preview.fingerprint,
      })
      this.#collectBasis(context, reviewed)
      const data = this.#payments.recordAttempt(context, { ...reviewed, previewId: input.previewId, kind: 'supplement' })
      return { data, effects: [{ kind: 'created' as const, reference: `InpatientPayment/${data.paymentId}`, versionId: '1' }] }
    })
  }

  paymentRecover(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPaymentRecoverInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.payment.recover',
      expectedVersions: {},
      dataSchema: inpatientPaymentResponseSchema.shape.data,
      authorize: () => {
        this.authorize(context)
        this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      this.snapshot(context, input.admissionId)
      const original = this.#payments.attempt(context, input.paymentId)
      if (original === undefined || original.admissionId !== input.admissionId || original.adjustment_id === null) {
        throw new BillingError('INPATIENT_FINANCIAL_SOURCE_CONFLICT', '原补收不属于本次后续财务更正')
      }
      const data = this.#payments.recoverAttempt(context, input.paymentId, input.expectedPaymentVersion)
      return {
        data,
        effects: data.version === original.version ? [] : [{ kind: 'created' as const, reference: `InpatientPaymentResolution/${data.paymentId}`, versionId: '1' }],
      }
    })
  }

  #refundBasis(context: ActorContext, input: z.infer<typeof inpatientFinancialRefundPreviewInputSchema>) {
    const snapshot = this.snapshot(context, input.admissionId)
    this.#assertFundsResolved(snapshot)
    if (snapshot.fingerprint !== input.expectedFingerprint) {
      throw new BillingError('INPATIENT_FINANCIAL_PREVIEW_STALE', '账目或资金已变化，请重新审阅财务差异')
    }
    const adjustment = snapshot.adjustments.find(item => item.adjustmentId === input.adjustmentId)
    const source = this.#payments.sources(context, input.admissionId).find(item => item.kind === input.sourceKind && item.id === input.sourceId)
    if (
      adjustment === undefined
      || (snapshot.insurance !== undefined
        ? !snapshot.insurance.ready || snapshot.adjustments.at(-1)?.adjustmentId !== adjustment.adjustmentId
        : adjustment.direction !== 'decrease')
      || source === undefined
    ) {
      throw new BillingError('INPATIENT_FINANCIAL_SOURCE_CONFLICT', '退款须关联本次住院的有效更正和原交易')
    }
    const balance = this.ledger.balance(context, source)
    if (
      balance.version !== input.expectedSourceVersion
      || input.amountFen > balance.refundableFen
      || (snapshot.insurance === undefined && input.amountFen > adjustment.remainingFen)
      || input.amountFen > snapshot.remainingRefundFen
    ) {
      throw new BillingError('INPATIENT_FINANCIAL_AMOUNT_CONFLICT', '退款超过当前更正依据、待退金额或原交易可退余额')
    }
    return source
  }

  refundPreview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialRefundPreviewInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.refund.preview',
      expectedVersions: {},
      dataSchema: inpatientFinancialRefundPreviewResponseSchema.shape.data,
      authorize: () => {
        this.authorize(context)
        this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      this.#refundBasis(context, input)
      const previewId = uuidv7()
      const commitToken = randomUUID()
      const expiresAt = new Date(Date.now() + 300_000).toISOString()
      const plan = resolvePaymentChannel(this.#simulator, context, input.simulatorRule)
      this.#repository.insertInpatientFinancialRefundPreview(context, {
        previewId,
        admissionId: input.admissionId,
        inputJson: JSON.stringify(input),
        tokenHash: hash(commitToken),
        actorHash: hash(context),
        expiresAt,
      })
      return {
        data: {
          previewId,
          commitToken,
          admissionId: input.admissionId,
          adjustmentId: input.adjustmentId,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          amountFen: input.amountFen,
          expectedOutcome: plan.outcome,
          expiresAt,
        },
        effects: [{ kind: 'created' as const, reference: `InpatientFinancialRefundPreview/${previewId}`, versionId: '1' }],
      }
    })
  }

  refundConfirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialRefundConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.refund.confirm',
      expectedVersions: {},
      dataSchema: refundResponseSchema.shape.data,
      authorize: () => {
        this.authorize(context)
        this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      const preview = this.#repository.findInpatientFinancialRefundPreview(context, input.previewId)
      if (
        preview === undefined
        || preview.admission_id !== input.admissionId
        || preview.consumed_at !== null
        || preview.token_hash !== hash(input.commitToken)
        || preview.actor_hash !== hash(context)
        || Date.parse(preview.expires_at) <= Date.now()
      ) {
        throw new BillingError('INPATIENT_FINANCIAL_PREVIEW_STALE', '退款预览失效，请重新审阅')
      }
      const reviewed = inpatientFinancialRefundPreviewInputSchema.parse(JSON.parse(preview.input_json))
      const source = this.#refundBasis(context, reviewed)
      const now = this.#inpatientContext.virtualTime(context)
      const refund = this.ledger.create(context, {
        source,
        basisId: reviewed.adjustmentId,
        ownerKind: 'inpatient',
        ownerId: input.admissionId,
        amountFen: reviewed.amountFen,
        simulatorRule: reviewed.simulatorRule,
        createdAt: now,
      })
      this.#repository.markInpatientFinancialRefundPreviewConsumed(context, input.previewId, now)
      return { data: refund, effects: [{ kind: 'created' as const, reference: `RefundTransaction/${refund.refundId}`, versionId: '1' }] }
    })
  }

  refundRecover(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialRefundRecoverInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.refund.recover',
      expectedVersions: {},
      dataSchema: refundResponseSchema.shape.data,
      authorize: () => {
        this.authorize(context)
        this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      const original = this.ledger.attempt(context, input.refundId)
      const basis = original !== undefined && this.#repository.hasInpatientFinancialAdjustment(context, input.admissionId, original.basisId)
      if (original === undefined || original.ownerKind !== 'inpatient' || original.ownerId !== input.admissionId || !basis) {
        throw new BillingError('INPATIENT_FINANCIAL_SOURCE_CONFLICT', '原退款不属于本次后续财务调整')
      }
      const refund = this.ledger.recover(context, input.refundId, input.expectedRefundVersion, this.#inpatientContext.virtualTime(context))
      return {
        data: refund,
        effects: refund.version === original.version ? [] : [{ kind: 'created' as const, reference: `RefundResolution/${refund.refundId}`, versionId: '1' }],
      }
    })
  }
}
