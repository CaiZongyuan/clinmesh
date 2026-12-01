import type { RepositoryContext } from '../../../kernel/index.ts'
import {
  paymentSimulatorRuleCode,
  resolvePaymentChannelPlan,
  type PaymentChannelPlan,
  type PaymentSimulatorRule,
} from '../domain/payment-channel-plan.ts'
import { BillingError, type BillingSimulatorPort } from '../ports.ts'

/** Freeze the synthetic channel query result when an attempt is created. */
export function resolvePaymentChannel(
  simulator: BillingSimulatorPort,
  context: RepositoryContext,
  rule: PaymentSimulatorRule,
): PaymentChannelPlan {
  const outcome = simulator.readPaymentSimulatorRule(context, paymentSimulatorRuleCode(rule))
  if (outcome === undefined) {
    throw new BillingError('CATALOG_CONFLICT', 'The payment simulator rule is unavailable')
  }
  return resolvePaymentChannelPlan(rule, outcome)
}
