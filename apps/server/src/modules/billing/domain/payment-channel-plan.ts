import type { paymentSimulatorRuleSchema } from '@clinmesh/contracts/his'
import type { z } from 'zod'

export type PaymentSimulatorRule = z.infer<typeof paymentSimulatorRuleSchema>
export type PaymentChannelOutcome = 'success' | 'declined' | 'ambiguous'

export interface PaymentChannelPlan {
  readonly outcome: PaymentChannelOutcome
  readonly recoveryOutcome: PaymentChannelOutcome
}

export function paymentSimulatorRuleCode(rule: PaymentSimulatorRule): string {
  return rule.startsWith('ambiguous') ? 'ambiguous' : rule
}

export function resolvePaymentChannelPlan(
  rule: PaymentSimulatorRule,
  storedOutcome: PaymentChannelOutcome,
): PaymentChannelPlan {
  return {
    outcome: storedOutcome,
    recoveryOutcome: rule === 'ambiguous'
      ? 'success'
      : rule === 'ambiguous-decline'
        ? 'declined'
        : 'ambiguous',
  }
}
