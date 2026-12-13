import { z } from 'zod'
import { diseasePackFollowUpProtocolSchema } from './disease-pack-declarations.ts'

const id = z.string().trim().min(1).max(128)
export const planSourceSchema = z.strictObject({ subjectKind: z.enum(['outpatient', 'patient']), subjectId: id })
export const activationSchema = z.strictObject({
  kind: z.literal('activate'), packId: id, packVersion: id, bindingRevision: z.number().int().positive(),
  decisionId: id.regex(/^[a-z][a-z0-9.-]*$/), protocol: diseasePackFollowUpProtocolSchema,
  goals: z.array(z.string().trim().min(1).max(500)).min(1).max(32), reason: z.string().trim().min(1).max(500),
  attendingRoleId: id.optional(), nurseRoleId: id.optional(), unitPool: z.boolean().optional(),
})
export const planDraftSchema = z.strictObject({ patientId: id, actions: z.array(activationSchema).min(1).max(16) })
  .refine(value => new Set(value.actions.map(action => action.decisionId)).size === value.actions.length, '同一决定只能选择一次')
export const carePlanSchema = activationSchema.extend({
  ...planSourceSchema.shape, planId: id, patientId: id, originEncounterId: id.nullable(), organizationId: id,
  authorRoleId: id, attendingRoleId: id, version: z.number().int().positive(), effectiveAt: z.iso.datetime({ offset: true }),
  status: z.enum(['active', 'on-hold', 'completed', 'revoked']), contentHash: id,
})
export type PlanSource = z.infer<typeof planSourceSchema>
export type PlanDraft = z.infer<typeof planDraftSchema>
export type CarePlan = z.infer<typeof carePlanSchema>
export const planListInput = z.strictObject({ patientId: id, subjectKind: planSourceSchema.shape.subjectKind.optional(), subjectId: id.optional() })
  .refine(input => Boolean(input.subjectKind) === Boolean(input.subjectId))
export const planReadInput = z.strictObject({ planId: id })
export const planCandidateSchema = z.strictObject({ packId: id, packVersion: id, bindingRevision: z.number().int().nonnegative(),
  adopted: z.boolean(), decisionId: activationSchema.shape.decisionId.optional(), protocol: diseasePackFollowUpProtocolSchema })
export const planListOutput = z.strictObject({ plans: z.array(carePlanSchema), candidates: z.array(planCandidateSchema).optional() })
export type PlanCandidate = z.infer<typeof planCandidateSchema>
export const planReadOutput = z.strictObject({ plan: carePlanSchema })
