import { paymentTendersSchema, type paymentSimulatorRuleSchema } from '@clinmesh/contracts/his'
import { refundAttemptSchema, type refundSourceKindSchema } from '@clinmesh/contracts/refunds'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import type { RepositoryContext } from '../../../kernel/index.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'
import { BillingError, type BillingSimulatorPort } from '../ports.ts'
import { resolvePaymentChannel } from './payment-channel.ts'

export type RefundSource = {
  kind: z.infer<typeof refundSourceKindSchema>
  id: string
  amountFen: number
  tenders?: z.infer<typeof paymentTendersSchema>
}

export interface RefundLedgerOptions {
  readonly repository: BillingRepository
  readonly simulator: BillingSimulatorPort
}

/** Money only: callers validate source identity, correction allowance and authorization inside their Command. */
export class RefundLedger {
  readonly #repository: BillingRepository
  readonly #simulator: BillingSimulatorPort

  constructor(options: RefundLedgerOptions) {
    this.#repository = options.repository
    this.#simulator = options.simulator
  }

  balance(context: RepositoryContext, source: RefundSource) {
    const row = this.#repository.readRefundSourceBalance(context, source.kind, source.id)
    return { ...row, refundableFen: Math.max(0, source.amountFen - row.refundedFen - row.reservedFen) }
  }

  basisBalance(context: RepositoryContext, basisId: string) {
    return this.#repository.readRefundBasisBalance(context, basisId)
  }

  sourceBasisBalance(context: RepositoryContext, source: RefundSource, basisId: string) {
    return this.#repository.readRefundSourceBasisBalance(context, source.kind, source.id, basisId)
  }

  attempt(context: RepositoryContext, refundId: string) {
    return this.#repository.findRefundAttempt(context, refundId)
  }

  attempts(context: RepositoryContext, ownerKind: 'outpatient' | 'inpatient', ownerId: string) {
    return this.#repository.listRefundAttempts(context, ownerKind, ownerId).map(({ recoveryOutcome: _recovery, ...attempt }) => attempt)
  }

  create(
    context: RepositoryContext,
    input: {
      source: RefundSource
      basisId: string
      ownerKind: 'outpatient' | 'inpatient'
      ownerId: string
      amountFen: number
      simulatorRule: z.infer<typeof paymentSimulatorRuleSchema>
      createdAt: string
    },
  ) {
    const amount = refundAttemptSchema.shape.amountFen.parse(input.amountFen)
    if (amount > this.balance(context, input.source).refundableFen) {
      throw new BillingError('WORKFLOW_CONFLICT', '退款超过原交易可退余额')
    }
    const { outcome, recoveryOutcome: recovery } = resolvePaymentChannel(this.#simulator, context, input.simulatorRule)
    const originalTenders = input.source.tenders === undefined
      ? [{ method: 'cash' as const, amountFen: input.source.amountFen }]
      : paymentTendersSchema.parse(input.source.tenders)
    if (originalTenders.reduce((sum, item) => sum + item.amountFen, 0) !== input.source.amountFen) {
      throw new BillingError('WORKFLOW_CONFLICT', '原交易方式金额不一致')
    }
    const used = this.#repository.listUsedRefundTendersBySource(context, input.source.kind, input.source.id)
    let remaining = amount
    const tenders = originalTenders.flatMap(tender => {
      const assigned = Math.min(remaining, Math.max(0, tender.amountFen - (used.find(item => item.method === tender.method)?.amountFen ?? 0)))
      remaining -= assigned
      return assigned > 0 ? [{ method: tender.method, amountFen: assigned }] : []
    })
    if (remaining !== 0) {
      throw new BillingError('WORKFLOW_CONFLICT', '原交易方式可退余额不足')
    }
    const refundId = uuidv7()
    this.#repository.insertRefundTransaction(context, {
      refundId,
      sourceKind: input.source.kind,
      sourceId: input.source.id,
      basisId: input.basisId,
      ownerKind: input.ownerKind,
      ownerId: input.ownerId,
      amountFen: amount,
      outcome,
      recoveryOutcome: recovery,
      correlationId: `sim-refund-${refundId}`,
      createdAt: input.createdAt,
      tenders,
    })
    const { recoveryOutcome: _recovery, ...attempt } = this.attempt(context, refundId)!
    return attempt
  }

  recover(context: RepositoryContext, refundId: string, expectedVersion: number, resolvedAt: string) {
    const attempt = this.attempt(context, refundId)
    if (attempt === undefined || attempt.version !== expectedVersion) {
      throw new BillingError('WORKFLOW_CONFLICT', '原退款版本已变化，请刷新账单')
    }
    if (attempt.outcome === 'ambiguous' && attempt.recoveryOutcome !== 'ambiguous') {
      this.#repository.insertRefundResolution(context, refundId, attempt.recoveryOutcome, resolvedAt)
    }
    const { recoveryOutcome: _recovery, ...result } = this.attempt(context, refundId)!
    return result
  }
}
