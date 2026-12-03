import { paymentRecordedTendersSchema } from '@clinmesh/contracts/his'
import type { RepositoryContext } from '../../../kernel/index.ts'
import type { BillingRepository, OutpatientAttemptRow } from '../infra/billing-repository.ts'

function formatPaymentAttempt(row: OutpatientAttemptRow) {
  return {
    amountFen: row.amount_fen,
    correlationId: row.correlation_id,
    createdAt: row.created_at,
    initialOutcome: row.initial_outcome,
    outcome: row.outcome,
    paymentId: row.payment_id,
    previewId: row.preview_id,
    resolvedAt: row.resolved_at,
    version: row.resolved_at === null ? 1 : 2,
  }
}

/** Outpatient allocation and bill projection. Collection facts belong to PaymentCollection. */
export class PaymentLedger {
  constructor(private readonly repository: BillingRepository) {}

  balance(context: RepositoryContext, chargeItemId: string) {
    return this.repository.readOutpatientChargeBalance(context, chargeItemId)
  }

  allocate(
    context: RepositoryContext,
    paymentId: string,
    caseId: string,
    chargeItemId: string,
    amountFen: number,
    position = 0,
  ): void {
    this.repository.insertOutpatientPaymentAllocation(context, paymentId, caseId, chargeItemId, amountFen, position)
  }

  attempt(context: RepositoryContext, paymentId: string) {
    const row = this.repository.findOutpatientAttempt(context, paymentId)
    if (row === undefined) return undefined
    return {
      ...formatPaymentAttempt(row),
      allocations: this.repository.listOutpatientAllocations(context, [paymentId]).get(paymentId) ?? [],
    }
  }

  attempts(context: RepositoryContext, caseId: string, page = 1, pageSize = 20) {
    const total = this.repository.countOutpatientAttempts(context, caseId)
    const rows = this.repository.listOutpatientAttemptsPage(context, caseId, page, pageSize)
    const paymentIds = rows.map(row => row.payment_id)
    const allocations = this.repository.listOutpatientAllocations(context, paymentIds)
    const tenders = this.repository.listCollectionTendersForPayments(context, paymentIds)
    return {
      items: rows.map(row => {
        const items = allocations.get(row.payment_id) ?? []
        const recordedTenders = paymentRecordedTendersSchema.parse(tenders.get(row.payment_id) ?? [])
        if (items.length === 0 || items.reduce((sum, item) => sum + item.amountFen, 0) !== row.amount_fen) {
          throw new Error('Collection allocations do not match the original payment')
        }
        return items.length === 1
          ? { ...formatPaymentAttempt(row), chargeItemId: items[0]!.chargeItemId, tenders: recordedTenders }
          : { ...formatPaymentAttempt(row), kind: 'multi-charge' as const, allocations: items, tenders: recordedTenders }
      }),
      page,
      pageSize,
      total,
    }
  }
}
