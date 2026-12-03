import type { paymentRecordedTendersSchema, paymentSimulatorRuleSchema } from '@clinmesh/contracts/his'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import type { RepositoryContext } from '../../../kernel/index.ts'
import type { BillingRepository, CollectionAttemptRow } from '../infra/billing-repository.ts'
import {
  BillingError,
  type BillingContextPort,
  type BillingSimulatorPort,
} from '../ports.ts'
import { resolvePaymentChannel } from './payment-channel.ts'

export interface PaymentCollectionOptions {
  readonly repository: BillingRepository
  readonly contextPort: BillingContextPort
  readonly simulator: BillingSimulatorPort
}

/** Money facts only. Business owners authorize, allocate and release inside their Command transaction. */
export class PaymentCollection {
  readonly #repository: BillingRepository
  readonly #contextPort: BillingContextPort
  readonly #simulator: BillingSimulatorPort

  constructor(options: PaymentCollectionOptions) {
    this.#repository = options.repository
    this.#contextPort = options.contextPort
    this.#simulator = options.simulator
  }

  #assertTransaction(): void {
    if (!this.#repository.inTransaction) {
      throw new BillingError('WORKFLOW_CONFLICT', '收款交易必须在原业务 Command 事务内执行')
    }
  }

  create(
    context: RepositoryContext,
    input: {
      owner: { kind: 'outpatient' | 'inpatient'; id: string }
      purpose: CollectionAttemptRow['purpose']
      previewId: string
      amountFen: number
      tenders: z.infer<typeof paymentRecordedTendersSchema>
      simulatorRule: z.infer<typeof paymentSimulatorRuleSchema>
      createdAt: string
    },
  ): CollectionAttemptRow {
    this.#assertTransaction()
    const identity = this.#contextPort.readPaymentOwnerIdentity(context, input.owner.id)
    if (
      identity === undefined
      || (identity.outpatientId !== null) !== (input.owner.kind === 'outpatient')
      || (input.purpose === 'outpatient-charge') !== (input.owner.kind === 'outpatient')
    ) {
      throw new BillingError('WORKFLOW_CONFLICT', '收款必须绑定原就诊及资金用途')
    }
    if (input.tenders.reduce((sum, item) => sum + item.amountFen, 0) !== input.amountFen) {
      throw new BillingError('WORKFLOW_CONFLICT', '支付方式金额必须等于本次收款金额')
    }
    const { outcome, recoveryOutcome } = resolvePaymentChannel(this.#simulator, context, input.simulatorRule)
    const paymentId = uuidv7()
    this.#repository.insertCollectionTransaction(context, {
      paymentId,
      ownerKind: input.owner.kind,
      ownerId: input.owner.id,
      patientId: identity.patientId,
      encounterId: identity.encounterId,
      purpose: input.purpose,
      previewId: input.previewId,
      amountFen: input.amountFen,
      outcome,
      recoveryOutcome,
      correlationId: `sim-${paymentId}`,
      createdAt: input.createdAt,
      tenders: input.tenders,
    })
    return this.attempt(context, paymentId)!
  }

  attempt(context: RepositoryContext, paymentId: string): CollectionAttemptRow | undefined {
    return this.#repository.findCollectionAttempt(context, paymentId)
  }

  tenders(context: RepositoryContext, paymentId: string) {
    return this.#repository.listCollectionTenders(context, paymentId)
  }

  recover(
    context: RepositoryContext,
    paymentId: string,
    expectedVersion: number,
    resolvedAt: string,
  ): { payment: CollectionAttemptRow; changed: boolean } {
    this.#assertTransaction()
    const payment = this.attempt(context, paymentId)
    if (payment === undefined || payment.version !== expectedVersion) {
      throw new BillingError('WORKFLOW_CONFLICT', '原收款版本已变化，请刷新账单')
    }
    if (payment.outcome !== 'ambiguous' || payment.recoveryOutcome === 'ambiguous') {
      return { payment, changed: false }
    }
    this.#repository.insertCollectionResolution(context, paymentId, payment.recoveryOutcome, resolvedAt)
    return {
      payment: { ...payment, outcome: payment.recoveryOutcome, resolvedAt, version: 2 },
      changed: true,
    }
  }
}
