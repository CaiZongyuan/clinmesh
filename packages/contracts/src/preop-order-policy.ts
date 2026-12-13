import { z } from 'zod'

export const preopOrderPolicies = ['continue-active', 'stop-on-completion'] as const
export const preopOrderPolicySchema = z.enum(preopOrderPolicies)
export type PreopOrderPolicy = z.infer<typeof preopOrderPolicySchema>
